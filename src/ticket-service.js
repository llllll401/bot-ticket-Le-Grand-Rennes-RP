import { randomBytes } from 'node:crypto';
import { ChannelType, OverwriteType, PermissionFlagsBits, RateLimitError, escapeMarkdown } from 'discord.js';
import { channelName, isRcStaffWorkflowTicket, RC_STAFF_ACCEPTED_ROLE_ID, RC_STAFF_WORKFLOW_STATUSES, slugify, statusLabel, ticketNumber, TYPE_BY_KEY } from './catalog.js';
import { cleanDossierText, MAX_INTERNAL_NOTES, MAX_INTERNAL_NOTE_LENGTH, MAX_ROLE_MESSAGE_LENGTH } from './dossier.js';
import { isFullCategory, isServerChannelLimit, isUnknownChannel, isUnknownMember, isUnknownMessage, UserError } from './errors.js';
import { inactivityDueAt, latestHumanMessageSince } from './inactivity.js';
import { KeyedLock } from './lock.js';
import { ChannelNameSynchronizer } from './name-sync.js';
import { snapshotOwnerWrites, STAFF_ACCESS, ticketOverwrites, OWNER_WRITE_PERMISSIONS } from './permissions.js';
import {
  initialTicketMessage, rcStaffApplicationForm, resolveOwnerCloseConfirmation, resolveOwnerCloseUnavailable,
  ticketGreeting, ticketPanel, TICKET_PANEL_VERSION, unbanApplicationForm,
} from './ui.js';

export { RC_STAFF_ACCEPTED_ROLE_ID } from './catalog.js';

// Un verrou par propriétaire protège aussi les déplacements entre deux types.
const slot = (ownerId) => ownerId;
const now = () => new Date().toISOString();
const STANDARD_WORKFLOW_STATUSES = Object.freeze(['waiting', 'claimed', 'progress', 'resolved']);
const hasLegacyRcStaffWorkflow = (ticket) => ticket?.type === 'rc_staff'
  && !['closed', 'deleted'].includes(ticket.status)
  && !RC_STAFF_WORKFLOW_STATUSES.includes(ticket.status);
const rateLimitDelay = (error) => Math.max(50, Math.max(
  Number(error?.retryAfter) || 0,
  Number(error?.sublimitTimeout) || 0,
  Number(error?.timeToReset) || 0,
) + 250);

export class TicketService {
  constructor({ config, store, botUserId, logger = console, clock = Date.now }) {
    this.config = config;
    this.store = store;
    this.botUserId = botUserId;
    this.logger = logger;
    this.clock = clock;
    this.stopped = false;
    // Noter immédiatement les messages reçus, même si le verrou du ticket est
    // occupé par une vérification ou une suppression automatique.
    this.pendingActivity = new Map();
    this.locks = new KeyedLock();
    this.reclassificationTimers = new Map();
    this.names = new ChannelNameSynchronizer({
      store, locks: this.locks, guildId: config.guildId, logger,
      onSynced: (channel, ticket) => this.#refreshPanel(channel, ticket),
    });
  }

  requireTicket(channelId) {
    const ticket = this.store.get(channelId);
    if (!ticket || ticket.status === 'deleted') throw new UserError('Ce salon n’est pas un ticket connu du bot.');
    return ticket;
  }

  #assertGuild(guild) {
    if (!guild || guild.id !== this.config.guildId) throw new UserError('Ce serveur n’est pas autorisé.');
  }

  async #fetchChannel(guild, ticket) {
    let channel;
    try {
      channel = await guild.channels.fetch(ticket.channelId, { force: true });
    } catch (error) {
      if (!isUnknownChannel(error)) throw error;
      channel = null;
    }
    if (!channel) {
      this.store.remove(ticket.channelId);
      this.pendingActivity.delete(ticket.channelId);
      this.names.cancel(ticket.channelId);
      this.#cancelReclassificationRetry(ticket.channelId);
      return null;
    }
    if (channel.guildId !== this.config.guildId || channel.type !== ChannelType.GuildText) {
      throw new Error(`Le salon ${ticket.channelId} n’est pas un salon texte de ce serveur.`);
    }
    return channel;
  }

  async #findExisting(guild, ownerId, type) {
    const ticket = this.store.findOpen(ownerId, type);
    if (!ticket) return null;
    return await this.#fetchChannel(guild, ticket) ? ticket : null;
  }

  async #assertRcStaffApplicantAllowed(guild, userId) {
    const blacklistRoleId = this.config.rcStaffBlacklistRoleId;
    if (!blacklistRoleId) return;

    let member;
    try {
      // Ne pas se fier au cache de l’interaction : le rôle de blacklist doit
      // être revérifié pour chaque nouvelle candidature.
      member = await guild.members.fetch({ user: userId, force: true });
    } catch (error) {
      if (isUnknownMember(error)) {
        throw new UserError('Impossible de vérifier votre accès au recrutement staff : vous ne faites plus partie du serveur.');
      }
      this.logger.error('Impossible de vérifier le rôle de blacklist staff avant une candidature :', error);
      throw new UserError('Impossible de vérifier votre accès au recrutement staff. Réessayez plus tard.');
    }
    if (!member || member.id !== userId || !member.roles?.cache?.has) {
      throw new UserError('Impossible de vérifier votre accès au recrutement staff. Réessayez plus tard.');
    }
    if (member.roles.cache.has(blacklistRoleId)) {
      throw new UserError('Vous ne pouvez pas ouvrir un ticket de recrutement staff : vous êtes blacklist staff et ne pouvez plus devenir staff.');
    }
  }

  #cancelReclassificationRetry(channelId) {
    const job = this.reclassificationTimers.get(channelId);
    if (!job) return;
    clearTimeout(job.timer);
    this.reclassificationTimers.delete(channelId);
  }

  #scheduleReclassificationRetry(guild, channelId, delay) {
    if (this.stopped || this.reclassificationTimers.has(channelId)) return;
    const ticket = this.store.get(channelId);
    if (!ticket?.pendingReclassification || ticket.status === 'deleted') return;
    const job = { timer: null };
    job.timer = setTimeout(() => {
      this.reclassificationTimers.delete(channelId);
      void this.#retryPendingReclassification(guild, channelId).catch((error) => {
        this.logger.error(`Impossible de reprendre le changement de catégorie du ticket #${ticketNumber(ticket.number)} :`, error);
      });
    }, Math.max(0, delay));
    // Une reprise différée ne doit jamais empêcher l’arrêt propre du bot.
    job.timer.unref?.();
    this.reclassificationTimers.set(channelId, job);
  }

  #deferReclassification(guild, ticket, error) {
    const current = this.store.get(ticket.channelId);
    if (!current?.pendingReclassification || current.status === 'deleted') return null;
    const delay = rateLimitDelay(error);
    const retryAt = new Date(this.clock() + delay).toISOString();
    const saved = this.store.save({
      ...current,
      pendingReclassification: { ...current.pendingReclassification, retryAt },
    });
    this.#scheduleReclassificationRetry(guild, saved.channelId, delay);
    this.logger.warn?.(`Changement de catégorie du ticket #${ticketNumber(saved.number)} différé par Discord (${Math.ceil(delay / 1000)} s).`);
    return { ticket: saved, delay, retryAt };
  }

  async #retryPendingReclassification(guild, channelId) {
    if (this.stopped) return;
    const stored = this.store.get(channelId);
    if (!stored?.pendingReclassification || stored.status === 'deleted') return;
    await this.locks.run(slot(stored.ownerId), async () => {
      const ticket = this.store.get(channelId);
      if (this.stopped || !ticket?.pendingReclassification || ticket.status === 'deleted') return;
      const retryAt = Date.parse(ticket.pendingReclassification.retryAt ?? '');
      const remaining = retryAt - this.clock();
      if (Number.isFinite(retryAt) && remaining > 0) {
        this.#scheduleReclassificationRetry(guild, channelId, remaining);
        return;
      }
      const channel = await this.#fetchChannel(guild, ticket);
      if (!channel || this.stopped) return;
      try {
        await this.#applyReclassification(guild, channel, ticket);
      } catch (error) {
        if (error instanceof RateLimitError) {
          this.#deferReclassification(guild, ticket, error);
          return;
        }
        // Le journal est conservé pour une reprise manuelle ou au redémarrage,
        // mais une erreur non transitoire ne doit pas faire tomber le bot.
        this.logger.error(`Changement de catégorie du ticket #${ticketNumber(ticket.number)} toujours interrompu :`, error);
      }
    });
  }

  #clearPendingDeletion(guild, ticket) {
    const restored = this.store.save({ ...ticket, pendingDeletion: null });
    if (restored.renamePending) this.names.schedule(guild, restored.channelId);
    return restored;
  }

  async #withTicket(guild, channelId, action, {
    restoreTransition = true, allowPendingReclassification = false, expectedCategory = null, authorize = null,
  } = {}) {
    this.#assertGuild(guild);
    const original = this.requireTicket(channelId);
    return this.locks.run(slot(original.ownerId), async () => {
      let ticket = this.requireTicket(channelId);
      const channel = await this.#fetchChannel(guild, ticket);
      if (!channel) throw new UserError('Ce salon de ticket n’existe plus.');
      if (ticket.pendingDeletion) ticket = this.#clearPendingDeletion(guild, ticket);
      if (ticket.pendingReclassification && !allowPendingReclassification) {
        const retryAt = Date.parse(ticket.pendingReclassification.retryAt ?? '');
        if (Number.isFinite(retryAt) && retryAt > this.clock()) {
          throw new UserError('Un changement de catégorie est en cours. Discord l’a différé : le bot le reprendra automatiquement.');
        }
        throw new UserError('Un changement de catégorie est interrompu. Un administrateur doit vérifier les droits et redémarrer le bot.');
      }
      if (expectedCategory && (ticket.type !== expectedCategory.type
        || (ticket.categoryRevision ?? 0) !== expectedCategory.revision)) {
        throw new UserError('La catégorie du ticket a changé. Relancez cette action.');
      }
      if (authorize) await authorize(ticket, channel);
      if (ticket.pendingTransition && restoreTransition) ticket = await this.#restoreTransition(guild, channel, ticket);
      return action(ticket, channel);
    });
  }

  async open(guild, user, typeKey) {
    this.#assertGuild(guild);
    if (!Object.hasOwn(TYPE_BY_KEY, typeKey)) throw new UserError('Cette catégorie de ticket n’existe pas.');
    if (user.id === this.botUserId) throw new UserError('Le bot ne peut pas ouvrir de ticket pour lui-même.');
    const type = TYPE_BY_KEY[typeKey];
    const categoryId = this.config.categoryIdsByType[typeKey];
    if (!categoryId) throw new Error(`ID de catégorie manquant pour ${type.label} dans config.json.`);
    return this.locks.run(slot(user.id), async () => {
      const existing = await this.#findExisting(guild, user.id, typeKey);
      if (existing?.pendingReclassification) {
        throw new UserError('Un changement de catégorie pour l’un de vos tickets est en cours. Prévenez l’équipe avant de réessayer.');
      }
      if (existing) return { created: false, ticket: existing };
      // Vérifier après les opérations asynchrones sous le verrou : une fermeture
      // du recrutement qui survient pendant la recherche d’un ticket existant
      // ne doit jamais laisser créer un nouveau ticket RC STAFF.
      if (typeKey === 'rc_staff' && !this.store.isRcStaffRecruitmentEnabled()) {
        throw new UserError('Le recrutement staff est actuellement fermé. La création de tickets RC STAFF est désactivée.');
      }
      if (typeKey === 'rc_staff') await this.#assertRcStaffApplicantAllowed(guild, user.id);

      const createdAt = now();
      let ticket = {
        channelId: '', number: this.store.allocateNumber(), type: typeKey,
        ownerId: user.id, ownerName: user.globalName || user.username || 'membre',
        status: typeKey === 'rc_staff' ? 'form_sent' : 'waiting', assignedTo: null, assignmentRevision: 0, categoryRevision: 0, progressDetail: null, urgent: false,
        staffRoleIds: [...this.config.staffRolesByType[typeKey]], roleSyncPending: null, internalNotes: [],
        pendingTransition: null, pendingDeletion: null, pendingReclassification: null,
        lastActivityAt: createdAt, inactivityReminder: null, resolutionCloseRequest: null,
        renamePending: false, panelMessageId: null, panelVersion: null,
        createdAt, updatedAt: createdAt, closedAt: null, closedBy: null, closedPermissions: null,
        deletedAt: null, deletedBy: null, deletionRequestedAt: null,
      };
      let channel;
      try {
        channel = await guild.channels.create({
          name: channelName(ticket),
          type: ChannelType.GuildText,
          parent: categoryId,
          topic: `Ticket #${ticketNumber(ticket.number)} | ${type.label} | Créateur : ${user.id}`,
          permissionOverwrites: ticketOverwrites(guild.id, this.botUserId, user.id, ticket.staffRoleIds),
          reason: `Ouverture du ticket #${ticketNumber(ticket.number)} par ${user.id}`,
        });
      } catch (error) {
        // Ne jamais contourner une catégorie pleine en créant le salon à la racine.
        if (isFullCategory(error)) {
          throw new UserError(`Impossible d’ouvrir le ticket : la catégorie ${type.label} est pleine. Prévenez l’équipe pour qu’elle libère de la place.`);
        }
        if (isServerChannelLimit(error)) {
          throw new UserError('Impossible d’ouvrir le ticket : la limite de salons du serveur est atteinte. Prévenez l’équipe.');
        }
        throw error;
      }
      ticket.channelId = channel.id;
      try {
        // Le registre existe avant l'envoi des boutons, afin qu'ils soient immédiatement utilisables.
        this.store.save(ticket);
      } catch (error) {
        try { await channel.delete('Échec de l’enregistrement du ticket'); }
        catch (rollbackError) { this.logger.error('Impossible de supprimer le salon après échec du stockage :', rollbackError); }
        throw error;
      }

      let warning = '';
      let panelMessage = null;
      try {
        // Le panneau reste tout en haut du salon, avant les éventuels messages
        // de formulaire propres à certaines catégories.
        panelMessage = await channel.send(initialTicketMessage(ticket));
        try {
          ticket.panelMessageId = panelMessage.id;
          ticket.panelVersion = TICKET_PANEL_VERSION;
          this.store.save(ticket);
        } catch (error) {
          this.logger.error('Ticket créé, mais ID du panneau non enregistré :', error);
          warning = 'Le ticket est ouvert, mais son panneau devra peut-être être réparé avec /ticket-panneau.';
        }
      } catch (error) {
        this.logger.error('Ticket créé, mais panneau impossible à envoyer :', error);
        warning = 'Le ticket est ouvert, mais le panneau n’a pas pu être envoyé. Prévenez le staff : /ticket-panneau permet de le rétablir.';
      }

      if (ticket.type === 'rc_staff') {
        try {
          // Les deux messages restent volontairement simples et séparés pour
          // que la personne puisse répondre directement sous le formulaire.
          await channel.send(ticketGreeting(ticket));
          await channel.send(rcStaffApplicationForm());
        } catch (error) {
          this.logger.error('Ticket RC STAFF créé, mais formulaire impossible à envoyer :', error);
          // Ne pas afficher « Formulaire envoyé » si Discord a refusé le message.
          ticket = this.store.save({ ...ticket, status: 'waiting', updatedAt: now(), renamePending: true });
          this.names.schedule(guild, ticket.channelId);
          const formWarning = 'Le ticket est ouvert, mais le formulaire RC STAFF n’a pas pu être envoyé. Prévenez le staff.';
          warning = warning ? `${warning} ${formWarning}` : formWarning;
          if (panelMessage) {
            try {
              await panelMessage.edit(ticketPanel(ticket));
            } catch (panelError) {
              this.logger.error('Formulaire RC STAFF absent et panneau impossible à actualiser :', panelError);
              warning += ' Le panneau n’a pas pu être actualisé : utilisez /ticket-panneau.';
            }
          }
        }
      }
      if (ticket.type === 'demande_unban') {
        try {
          // Comme pour le recrutement staff, laisser le membre répondre sous
          // un formulaire normal, séparé du panneau de gestion.
          await channel.send(ticketGreeting(ticket));
          await channel.send(unbanApplicationForm());
        } catch (error) {
          this.logger.error('Ticket Demande UNBAN créé, mais formulaire impossible à envoyer :', error);
          const formWarning = 'Le ticket est ouvert, mais le formulaire de demande de déban n’a pas pu être envoyé. Prévenez le staff.';
          warning = warning ? `${warning} ${formWarning}` : formWarning;
        }
      }
      return { created: true, ticket: this.store.get(channel.id), warning };
    });
  }

  async #refreshPanel(channel, ticket) {
    let message = null;
    if (ticket.panelMessageId) {
      try {
        message = await channel.messages.fetch(ticket.panelMessageId);
      } catch (error) {
        if (!isUnknownMessage(error)) throw error;
      }
    }
    if (message) {
      await message.edit(ticketPanel(ticket));
      if (ticket.panelVersion !== TICKET_PANEL_VERSION) {
        this.store.save({ ...ticket, panelVersion: TICKET_PANEL_VERSION });
      }
      return message;
    }
    message = await channel.send(ticketPanel(ticket));
    this.store.save({ ...ticket, panelMessageId: message.id, panelVersion: TICKET_PANEL_VERSION });
    return message;
  }

  async #announceTransition(channel, ticket, actorId) {
    await channel.send({
      content: `${escapeMarkdown(statusLabel(ticket))} • Mise à jour par <@${actorId}>.`,
      allowedMentions: { parse: [] },
    });
  }

  async #restoreTransition(guild, channel, ticket) {
    const previousWrites = ticket.pendingTransition.ownerWrites;
    if (previousWrites) {
      await channel.permissionOverwrites.edit(ticket.ownerId, previousWrites, {
        type: OverwriteType.Member, reason: 'Restauration après une transition interrompue',
      });
    }
    const restored = { ...ticket, pendingTransition: null, renamePending: true };
    this.store.save(restored);
    this.names.schedule(guild, ticket.channelId);
    try { await this.#refreshPanel(channel, restored); }
    catch (error) { this.logger.error('Transition restaurée, mais panneau non actualisé :', error); }
    return this.store.get(ticket.channelId);
  }

  async #commitTransition(guild, channel, oldTicket, nextTicket, actorId, ownerChange = null) {
    // Journaliser l’état précédent avant les appels Discord permet de le restaurer
    // au redémarrage si le processus s’arrête entre deux opérations.
    const pending = { ...oldTicket, pendingTransition: { ownerWrites: ownerChange?.before ?? null } };
    this.store.save(pending);
    const committed = { ...nextTicket, pendingTransition: null, renamePending: true };
    try {
      if (ownerChange) {
        await channel.permissionOverwrites.edit(oldTicket.ownerId, ownerChange.after, {
          type: OverwriteType.Member, reason: `Gestion du ticket #${ticketNumber(oldTicket.number)}`,
        });
      }
      this.store.save(committed);
    } catch (error) {
      try {
        const current = await this.#fetchChannel(guild, pending);
        if (current) await this.#restoreTransition(guild, current, pending);
      } catch (rollbackError) {
        // Le journal reste en place et la restauration sera retentée au démarrage.
        this.logger.error('Impossible de restaurer la transition du ticket :', rollbackError);
      }
      throw error;
    }

    // Discord limite les renommages : ne pas bloquer les autres actions du ticket.
    this.names.schedule(guild, committed.channelId);
    const warnings = [];
    try { await this.#refreshPanel(channel, committed); }
    catch (error) {
      this.logger.error('Statut enregistré, mais panneau non mis à jour :', error);
      warnings.push('Le panneau n’a pas pu être actualisé : utilisez /ticket-panneau.');
    }
    try { await this.#announceTransition(channel, committed, actorId); }
    catch (error) {
      this.logger.error('Statut enregistré, mais message de suivi non envoyé :', error);
      warnings.push('Le message de suivi n’a pas pu être envoyé.');
    }
    return { ticket: this.store.get(oldTicket.channelId), warning: warnings.join(' ') };
  }

  async setStatus(guild, channelId, status, actorId, detail = '', { expectedAssignee, expectedAssignmentRevision, expectedCategory, authorize } = {}) {
    if (!STANDARD_WORKFLOW_STATUSES.includes(status)) throw new Error('Transition de statut invalide.');
    const cleanedDetail = String(detail).replace(/\s+/g, ' ').trim();
    if (status === 'progress' && (cleanedDetail.length < 2 || cleanedDetail.length > 40 || !slugify(cleanedDetail))) {
      throw new UserError('Indiquez une étape de 2 à 40 caractères contenant au moins une lettre ou un chiffre.');
    }
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé. Rouvrez-le avant de modifier son statut.');
      if (status === 'claimed') {
        if (expectedAssignee !== undefined && (ticket.assignedTo !== expectedAssignee
          || (ticket.assignmentRevision ?? 0) !== expectedAssignmentRevision)) {
          throw new UserError('Le responsable a changé depuis votre demande. Relancez la prise en charge.');
        }
        if (ticket.assignedTo && ticket.assignedTo !== actorId && expectedAssignee === undefined) {
          return { ticket, conflict: ticket.assignedTo };
        }
      }
      const progressDetail = status === 'progress' ? cleanedDetail : null;
      const assignedTo = status === 'waiting' ? null : (status === 'claimed' ? actorId : (ticket.assignedTo || actorId));
      if (ticket.status === status && ticket.progressDetail === progressDetail && ticket.assignedTo === assignedTo) {
        if (ticket.renamePending) this.names.schedule(guild, channelId, { retryNow: true });
        return { ticket, warning: '', unchanged: true };
      }
      const assignmentRevision = (ticket.assignmentRevision ?? 0) + Number(ticket.assignedTo !== assignedTo);
      // Reprendre le traitement annule une demande de fermeture précédente :
      // ses boutons, éventuellement encore visibles, ne pourront plus fermer le ticket.
      const resolutionCloseRequest = status === 'resolved' ? ticket.resolutionCloseRequest : null;
      const next = {
        ...ticket, status, progressDetail, assignedTo, assignmentRevision,
        resolutionCloseRequest, updatedAt: now(),
      };
      return this.#commitTransition(guild, channel, ticket, next, actorId);
    }, { expectedCategory, authorize });
  }

  async resolveAndRequestOwnerClose(guild, channelId, actorId, { expectedCategory, authorize } = {}) {
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé. Rouvrez-le avant de le traiter.');
      if (ticket.resolutionCloseRequest) {
        // Le message peut avoir été supprimé, ou le bot peut avoir perdu le
        // droit de le consulter. Dans ce cas, ne pas laisser son ancien ID
        // bloquer le traitement : !resolve recrée une demande utilisable.
        let confirmation = null;
        try {
          confirmation = await channel.messages.fetch(ticket.resolutionCloseRequest.messageId);
        } catch (error) {
          if (!isUnknownMessage(error)) {
            this.logger.warn?.('Impossible de relire la demande de fermeture existante ; elle sera recréée :', error);
          }
        }
        if (confirmation?.id === ticket.resolutionCloseRequest.messageId) {
          return { ticket, alreadyRequested: true, warning: '' };
        }
        ticket = this.store.save({ ...ticket, resolutionCloseRequest: null });
      }

      let resolved = ticket;
      let warning = '';
      if (ticket.status !== 'resolved') {
        const assignedTo = ticket.assignedTo || actorId;
        const next = {
          ...ticket, status: 'resolved', progressDetail: null, assignedTo,
          assignmentRevision: (ticket.assignmentRevision ?? 0) + Number(ticket.assignedTo !== assignedTo),
          resolutionCloseRequest: null, updatedAt: now(),
        };
        const transition = await this.#commitTransition(guild, channel, ticket, next, actorId);
        resolved = transition.ticket;
        warning = transition.warning;
      }

      let message;
      try {
        message = await channel.send(resolveOwnerCloseConfirmation(resolved));
      } catch (error) {
        this.logger.error('Ticket traité, mais demande de fermeture impossible à envoyer :', error);
        throw new UserError('Le ticket est traité, mais la demande de fermeture n’a pas pu être envoyée au créateur.');
      }
      try {
        const saved = this.store.save({
          ...resolved,
          resolutionCloseRequest: { messageId: message.id, requestedBy: actorId, requestedAt: now() },
        });
        return { ticket: saved, warning, alreadyRequested: false };
      } catch (error) {
        // Un message dont l’identifiant n’est pas enregistré ne doit jamais
        // permettre de fermer un ticket. Retirer immédiatement ses boutons.
        this.logger.error('Demande de fermeture envoyée, mais impossible à enregistrer :', error);
        try { await message.edit(resolveOwnerCloseUnavailable()); }
        catch (editError) { this.logger.error('Impossible de désactiver une demande de fermeture non enregistrée :', editError); }
        throw new UserError('Le ticket est traité, mais la demande de fermeture n’a pas pu être enregistrée. Relancez `!resolve`.');
      }
    }, { expectedCategory, authorize });
  }

  async answerResolutionCloseRequest(guild, channelId, messageId, actorId, close) {
    if (typeof close !== 'boolean') throw new Error('La réponse de fermeture doit être booléenne.');
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      const request = ticket.resolutionCloseRequest;
      if (!request || request.messageId !== messageId) {
        throw new UserError('Cette demande de fermeture a expiré ou a déjà été traitée.');
      }
      // Confirmer la fermeture reste réservé au créateur, mais toute personne
      // qui voit le ticket peut l’annuler et le laisser continuer.
      if (!close) {
        return { ticket: this.store.save({ ...ticket, resolutionCloseRequest: null }), closed: false };
      }
      if (ticket.ownerId !== actorId) throw new UserError('Seul le créateur du ticket peut confirmer sa fermeture.');
      return {
        ...(await this.#deleteConfirmed(guild, ticket, channel, actorId, {
          reason: `Fermé par le propriétaire du ticket #${ticketNumber(ticket.number)} (${actorId})`,
        })),
        closed: true,
      };
    }, { restoreTransition: false, allowPendingReclassification: true });
  }

  async setRcStaffStatus(guild, channelId, status, actorId, { expectedCategory, authorize } = {}) {
    if (!['review', 'oral_accepted', 'oral_refused'].includes(status)) throw new Error('Transition RC STAFF invalide.');
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.type !== 'rc_staff') throw new UserError('Cette action est réservée aux tickets RC STAFF.');
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé. Rouvrez-le avant de modifier son statut.');
      if (status === 'review' && ticket.status !== 'form_sent') {
        throw new UserError('Le formulaire doit d’abord être marqué « Formulaire envoyé » avant l’étude.');
      }
      if (['oral_accepted', 'oral_refused'].includes(status)
        && !['review', 'oral_accepted', 'oral_refused'].includes(ticket.status)) {
        throw new UserError('Le ticket doit être « En étude » avant la décision orale.');
      }

      let grantedRole = false;
      let member = null;
      if (status === 'oral_accepted') {
        try {
          member = await guild.members.fetch({ user: ticket.ownerId, force: true });
        } catch (error) {
          if (isUnknownMember(error)) {
            throw new UserError('Le créateur ne fait plus partie du serveur : le rôle RC STAFF ne peut pas lui être attribué.');
          }
          this.logger.error('Impossible de charger le créateur avant l’attribution du rôle RC STAFF :', error);
          throw new UserError('Impossible de retrouver le créateur pour lui attribuer le rôle RC STAFF.');
        }
        if (!member || member.id !== ticket.ownerId || !member.roles?.add) {
          throw new UserError('Impossible de retrouver le créateur pour lui attribuer le rôle RC STAFF.');
        }
        if (!member.roles.cache?.has(RC_STAFF_ACCEPTED_ROLE_ID)) {
          try {
            await member.roles.add(
              RC_STAFF_ACCEPTED_ROLE_ID,
              `Acceptation orale du ticket #${ticketNumber(ticket.number)} par ${actorId}`,
            );
            grantedRole = true;
          } catch (error) {
            this.logger.error('Impossible d’attribuer le rôle RC STAFF au créateur :', error);
            throw new UserError('Impossible d’ajouter le rôle RC STAFF au créateur. Vérifiez le rôle et sa position dans la hiérarchie du bot.');
          }
        }
      }

      const next = {
        ...ticket, status, progressDetail: null, resolutionCloseRequest: null, updatedAt: now(),
      };
      try {
        const result = await this.#commitTransition(guild, channel, ticket, next, actorId);
        return { ...result, roleGranted: grantedRole };
      } catch (error) {
        // Si l'écriture de la transition échoue après l'ajout, éviter de laisser
        // un rôle accordé sans décision enregistrée. Ne jamais retirer un rôle
        // qui était déjà présent avant l'action.
        if (grantedRole && member?.roles?.remove) {
          try {
            await member.roles.remove(
              RC_STAFF_ACCEPTED_ROLE_ID,
              `Annulation de l’acceptation orale du ticket #${ticketNumber(ticket.number)}`,
            );
          } catch (rollbackError) {
            this.logger.error('Statut RC STAFF non enregistré et rôle impossible à retirer :', rollbackError);
          }
        }
        throw error;
      }
    }, { expectedCategory, authorize });
  }

  async toggleAssignment(guild, channelId, actorId, { expectedCategory, expectedAssignmentRevision, authorize } = {}) {
    if (!Number.isSafeInteger(expectedAssignmentRevision) || expectedAssignmentRevision < 0) {
      throw new UserError('Ce bouton a expiré. Utilisez le panneau actualisé.');
    }
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé.');
      if (isRcStaffWorkflowTicket(ticket)) {
        throw new UserError('L’attribution standard n’est pas disponible pour un ticket RC STAFF. Utilisez le panneau actualisé.');
      }
      const revision = ticket.assignmentRevision ?? 0;
      // Deux clics sur le même panneau ne doivent pas prendre puis aussitôt
      // laisser le ticket, ni modifier une attribution qui a changé entre-temps.
      if (revision !== expectedAssignmentRevision) {
        throw new UserError('Le responsable a changé depuis l’affichage. Utilisez le bouton actualisé ou /ticket-panneau.');
      }
      if (ticket.assignedTo && ticket.assignedTo !== actorId) return { ticket, conflict: ticket.assignedTo };
      if (revision === Number.MAX_SAFE_INTEGER) {
        throw new UserError('Le compteur d’attribution est épuisé. Prévenez un administrateur.');
      }
      const released = ticket.assignedTo === actorId;
      const next = {
        ...ticket, status: released ? 'waiting' : 'claimed', assignedTo: released ? null : actorId,
        progressDetail: null, assignmentRevision: revision + 1, updatedAt: now(),
      };
      const result = await this.#commitTransition(guild, channel, ticket, next, actorId);
      return { ...result, released };
    }, { expectedCategory, authorize });
  }

  async setUrgent(guild, channelId, urgent, actorId, { expectedCategory, authorize } = {}) {
    if (typeof urgent !== 'boolean') throw new Error('Priorité invalide.');
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé.');
      if (Boolean(ticket.urgent) === urgent) return { ticket, warning: '', unchanged: true };
      // Ne pas changer updatedAt : l'ancienneté de la file dépend du statut,
      // pas d'un ajustement de priorité.
      // La priorité fait partie du nom du salon : demander sa synchronisation
      // sans attendre Discord ni retarder l’action du staff.
      const next = this.store.save({ ...ticket, urgent, renamePending: true });
      this.names.schedule(guild, channelId);
      const warnings = [];
      try { await this.#refreshPanel(channel, next); }
      catch (error) {
        this.logger.error('Priorité enregistrée, mais panneau non actualisé :', error);
        warnings.push('Le panneau n’a pas pu être actualisé : utilisez /ticket-panneau.');
      }
      try {
        await channel.send({
          content: `${urgent ? '🚨 Priorité urgente' : 'Priorité normale'} • Mise à jour par <@${actorId}>.`,
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        this.logger.error('Priorité enregistrée, mais message de suivi non envoyé :', error);
        warnings.push('Le message de suivi n’a pas pu être envoyé.');
      }
      return { ticket: this.store.get(channelId), warning: warnings.join(' ') };
    }, { expectedCategory, authorize });
  }

  async #applyReclassification(guild, channel, ticket) {
    const journal = ticket.pendingReclassification;
    const targetType = journal.targetType;
    const desired = this.config.staffRolesByType[targetType];
    const categoryId = this.config.categoryIdsByType[targetType];
    const candidates = [...new Set([...journal.candidateRoleIds, ...ticket.staffRoleIds, ...(ticket.roleSyncPending ?? []), ...desired])];
    if (candidates.length !== journal.candidateRoleIds.length) {
      // Inclure les rôles d'une configuration modifiée avant de toucher Discord.
      ticket = this.store.save({ ...ticket, pendingReclassification: { ...journal, candidateRoleIds: candidates } });
    }
    const reason = `Changement de catégorie du ticket #${ticketNumber(ticket.number)} par ${journal.actorId}`;
    // Retirer les anciens rôles AVANT d'accorder les nouveaux ; ne pas toucher
    // aux accès manuels d'autres rôles ou membres, ni synchroniser la catégorie.
    for (const roleId of candidates) {
      if (!desired.includes(roleId) && channel.permissionOverwrites.cache.has(roleId)) {
        await channel.permissionOverwrites.delete(roleId, reason);
      }
    }
    for (const roleId of desired) {
      await channel.permissionOverwrites.edit(roleId, STAFF_ACCESS, { type: OverwriteType.Role, reason });
    }
    await channel.edit({
      parent: categoryId, lockPermissions: false,
      topic: `Ticket #${ticketNumber(ticket.number)} | ${TYPE_BY_KEY[targetType].label} | Créateur : ${ticket.ownerId}`,
      reason,
    });
    const next = this.store.save({
      ...ticket, type: targetType, categoryRevision: (ticket.categoryRevision ?? 0) + 1,
      // Reclasser vers RC STAFF doit aussi adopter le workflow dédié : laisser
      // « waiting » ici ferait réapparaître les boutons des tickets standards.
      status: targetType === 'rc_staff' ? 'form_sent' : 'waiting', assignedTo: null,
      progressDetail: null, resolutionCloseRequest: null,
      assignmentRevision: (ticket.assignmentRevision ?? 0) + Number(ticket.assignedTo !== null),
      staffRoleIds: [...desired], roleSyncPending: null, pendingReclassification: null,
      renamePending: true, updatedAt: now(),
    });
    this.#cancelReclassificationRetry(channel.id);
    this.names.schedule(guild, channel.id);
    const warnings = [];
    try { await this.#refreshPanel(channel, next); }
    catch (error) {
      this.logger.error('Catégorie changée, mais panneau non actualisé :', error);
      warnings.push('Le panneau n’a pas pu être actualisé : utilisez /ticket-panneau.');
    }
    if (targetType === 'rc_staff') {
      try {
        // Comme lors d’une ouverture directe, conserver le panneau, le bonjour
        // puis le formulaire pour toute candidature RC STAFF créée par un
        // changement de catégorie.
        await channel.send(ticketGreeting(next));
        await channel.send(rcStaffApplicationForm());
      } catch (error) {
        this.logger.error('Catégorie changée vers RC STAFF, mais formulaire impossible à envoyer :', error);
        warnings.push('Le formulaire RC STAFF n’a pas pu être envoyé. Prévenez le staff.');
      }
    }
    try {
      const content = targetType === 'rc_staff'
        ? '🔄 Catégorie : **RC STAFF**. Le parcours de recrutement est prêt.'
        : `🔄 Catégorie : **${TYPE_BY_KEY[targetType].label}**. Le ticket est remis en attente.`;
      await channel.send({
        content,
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      this.logger.error('Catégorie changée, mais message de suivi non envoyé :', error);
      warnings.push('Le message de suivi n’a pas pu être envoyé.');
    }
    return { ticket: this.store.get(channel.id), warning: warnings.join(' ') };
  }

  async changeCategory(guild, channelId, targetType, actorId, { expectedCategory, authorize } = {}) {
    if (!Object.hasOwn(TYPE_BY_KEY, targetType)) throw new UserError('Choisissez une catégorie valide.');
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Rouvrez cet ancien ticket avant de changer sa catégorie.');
      if (ticket.type === targetType) return { ticket, warning: '', unchanged: true };
      const existing = await this.#findExisting(guild, ticket.ownerId, targetType);
      if (existing) throw new UserError('Ce membre possède déjà un ticket ouvert dans la catégorie choisie.');
      const pending = this.store.save({
        ...ticket, pendingReclassification: {
          targetType, actorId, requestedAt: now(), retryAt: null,
          candidateRoleIds: [...new Set([...ticket.staffRoleIds, ...(ticket.roleSyncPending ?? []), ...this.config.staffRolesByType[targetType]])],
        },
      });
      try {
        return await this.#applyReclassification(guild, channel, pending);
      } catch (error) {
        if (error instanceof RateLimitError) {
          const deferred = this.#deferReclassification(guild, pending, error);
          if (deferred) {
            return {
              ticket: deferred.ticket, deferred: true, retryAt: deferred.retryAt, retryDelay: deferred.delay,
              warning: 'Discord limite temporairement ce changement de catégorie. La reprise est planifiée automatiquement.',
            };
          }
        }
        this.logger.error('Changement de catégorie interrompu :', error);
        // Si le salon a disparu, finaliser sa suppression ; sinon conserver le
        // journal et les deux emplacements réservés jusqu'à la reprise.
        let channelExists = null;
        try { channelExists = Boolean(await this.#fetchChannel(guild, pending)); }
        catch (checkError) { this.logger.error('Impossible de vérifier le salon après interruption :', checkError); }
        if (channelExists === false) throw new UserError('Le salon de ce ticket n’existe plus.');
        if (isFullCategory(error)) {
          throw new UserError('La catégorie Discord est pleine et certains accès ont pu changer. Prévenez un administrateur, libérez de la place puis redémarrez le bot.');
        }
        throw new UserError('Le changement de catégorie est interrompu et certains accès ont pu changer. Prévenez un administrateur, vérifiez les droits puis redémarrez le bot.');
      }
    }, { expectedCategory, authorize });
  }

  async addInternalNote(guild, channelId, actorId, value, { expectedCategory, authorize } = {}) {
    const text = cleanDossierText(value, MAX_INTERNAL_NOTE_LENGTH, 'La note interne');
    return this.#withTicket(guild, channelId, async (ticket) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé.');
      const notes = ticket.internalNotes ?? [];
      if (notes.length >= MAX_INTERNAL_NOTES) throw new UserError(`Ce dossier contient déjà ${MAX_INTERNAL_NOTES} notes internes.`);
      const saved = this.store.save({
        ...ticket, internalNotes: [...notes, { authorId: actorId, createdAt: now(), text }],
      });
      // Une note interne ne doit jamais être publiée dans le salon du membre.
      return { count: saved.internalNotes.length };
    }, { expectedCategory, authorize });
  }

  async getInternalNotes(guild, channelId, { expectedCategory, authorize } = {}) {
    return this.#withTicket(guild, channelId, async (ticket) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé.');
      return ticket.internalNotes ?? [];
    }, { expectedCategory, authorize });
  }

  async notifyRole(guild, channelId, actorId, roleId, value, { expectedCategory, authorize } = {}) {
    const text = cleanDossierText(value, MAX_ROLE_MESSAGE_LENGTH, 'Le message au rôle');
    if (typeof roleId !== 'string' || !/^\d{17,20}$/.test(roleId) || roleId === guild.id) {
      throw new UserError('Choisissez un rôle du serveur autre que @everyone.');
    }
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé.');
      let role;
      try { role = await guild.roles.fetch(roleId, { force: true }); }
      catch (error) {
        if (Number(error?.code) !== 10011) throw error;
      }
      if (!role || role.id !== roleId || role.guild?.id !== guild.id) throw new UserError('Ce rôle est introuvable sur ce serveur.');
      if (!role.mentionable) {
        const bot = await guild.members.fetchMe({ force: true });
        if (!channel.permissionsFor(bot)?.has(PermissionFlagsBits.MentionEveryone)) {
          throw new UserError('Ce rôle n’est pas mentionnable. Rendez-le mentionnable ou autorisez le bot à mentionner les rôles dans ce salon.');
        }
      }
      await channel.send({
        content: `<@&${roleId}> • Demande de <@${actorId}> :\n${escapeMarkdown(text)}`,
        // Même si le texte contient @everyone, un utilisateur ou un autre rôle,
        // seul le rôle choisi peut être notifié.
        allowedMentions: { parse: [], roles: [roleId] },
      });
      return { roleId };
    }, { expectedCategory, authorize });
  }

  #saveActivity(ticket, timestamp) {
    const previous = Date.parse(ticket.lastActivityAt ?? ticket.createdAt);
    if (timestamp <= previous) return ticket;
    return this.store.save({ ...ticket, lastActivityAt: new Date(timestamp).toISOString(), inactivityReminder: null });
  }

  #flushPendingActivity(ticket) {
    const timestamp = this.pendingActivity.get(ticket.channelId);
    if (timestamp === undefined) return ticket;
    const updated = this.#saveActivity(ticket, timestamp);
    if (this.pendingActivity.get(ticket.channelId) === timestamp) this.pendingActivity.delete(ticket.channelId);
    return updated;
  }

  // Ne stocker que la date du message : son contenu n'est ni lu ni archivé.
  async recordMessageActivity(message) {
    if (this.stopped || message.guildId !== this.config.guildId || message.author?.bot !== false || message.webhookId
      || !Number.isFinite(message.createdTimestamp) || message.createdTimestamp < 0
      || message.createdTimestamp > 8.64e15) return;
    const original = this.store.get(message.channelId);
    if (!original || ['closed', 'deleted'].includes(original.status)) return;
    const previous = this.pendingActivity.get(original.channelId) ?? 0;
    this.pendingActivity.set(original.channelId, Math.max(previous, message.createdTimestamp));
    return this.locks.run(slot(original.ownerId), () => {
      const ticket = this.store.get(original.channelId);
      if (!ticket || ['closed', 'deleted'].includes(ticket.status)) {
        this.pendingActivity.delete(original.channelId);
        return;
      }
      this.#flushPendingActivity(ticket);
    });
  }

  async remindOwner(guild, channelId, actorId, { expectedCategory, authorize } = {}) {
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Ce ticket est fermé.');
      await channel.send({
        content: `🔔 <@${ticket.ownerId}>, l’équipe vous invite à répondre dans ce salon. • Rappel demandé par <@${actorId}>.`,
        allowedMentions: { parse: [], users: [ticket.ownerId] },
      });
      return { ownerId: ticket.ownerId };
    }, { expectedCategory, authorize });
  }

  async #ensureInactivityPermissions(guild, channel, { deleting = false } = {}) {
    const [, bot] = await Promise.all([guild.roles.fetch(), guild.members.fetchMe({ force: true })]);
    const permissions = bot && channel.permissionsFor(bot);
    const required = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory
      | (deleting ? PermissionFlagsBits.ManageChannels : PermissionFlagsBits.SendMessages);
    if (!permissions?.has(required)) {
      throw new Error('Permissions insuffisantes pour vérifier l’historique et traiter l’inactivité en sécurité.');
    }
  }

  async #sendInactivityReminder(channel, ticket) {
    if (!this.store.isAutomaticRemindersEnabled()) return {};
    const activityAt = ticket.lastActivityAt ?? ticket.createdAt;
    const attemptedAt = new Date(this.clock()).toISOString();
    const previous = ticket.inactivityReminder;
    const pending = previous?.state === 'sending'
      ? { ...previous, attemptedAt }
      : { state: 'sending', activityAt, attemptedAt, nonce: randomBytes(12).toString('hex') };
    // Journaliser avant l'envoi : une réponse incertaine ne peut jamais
    // déclencher la suppression tant qu'un rappel n'est pas confirmé.
    ticket = this.store.save({ ...ticket, inactivityReminder: pending });
    if (!this.store.isAutomaticRemindersEnabled()) {
      this.store.save({ ...ticket, inactivityReminder: null });
      return {};
    }
    const automaticDeletionEnabled = this.store.isAutomaticDeletionEnabled();
    const content = automaticDeletionEnabled
      ? `⏰ <@${ticket.ownerId}>, ce ticket est inactif depuis 2 h. Répondez dans ce salon principal (pas dans un fil). Sans nouveau message d’un membre dans les 2 h, le salon et tous ses messages seront définitivement supprimés, sans transcription.`
      : `⏰ <@${ticket.ownerId}>, ce ticket est toujours inactif. Répondez dans ce salon principal (pas dans un fil). La suppression automatique est désactivée : sans nouveau message dans les 2 h, le bot enverra un nouveau rappel.`;
    const message = await channel.send({
      content,
      allowedMentions: { parse: [], users: [ticket.ownerId] },
      nonce: pending.nonce, enforceNonce: true,
    });
    ticket = this.#flushPendingActivity(ticket);
    if (!ticket.inactivityReminder || ticket.inactivityReminder.nonce !== pending.nonce) return { activity: true };
    if (!/^\d{17,20}$/.test(message?.id ?? '')) throw new Error('Impossible de confirmer l’envoi du rappel Discord.');
    // Même après une réponse réseau retardée ou un renvoi dédupliqué, laisser
    // 2 h complètes après la confirmation de l'envoi.
    const sentAt = new Date(Math.max(this.clock(), Number(message.createdTimestamp) || 0)).toISOString();
    this.store.save({
      ...ticket, inactivityReminder: { state: 'sent', activityAt, sentAt, messageId: message.id },
    });
    return { reminded: true };
  }

  async checkInactivity(guild, channelId) {
    this.#assertGuild(guild);
    if (!this.store.isAutomaticRemindersEnabled()) return {};
    const original = this.store.get(channelId);
    if (!original || inactivityDueAt(original) > this.clock() || this.stopped) return {};
    return this.locks.run(slot(original.ownerId), async () => {
      if (!this.store.isAutomaticRemindersEnabled()) return {};
      let ticket = this.store.get(channelId);
      if (!ticket || this.stopped) return {};
      ticket = this.#flushPendingActivity(ticket);
      if (inactivityDueAt(ticket) > this.clock()) return {};
      const channel = await this.#fetchChannel(guild, ticket);
      if (!channel || this.stopped) return {};
      await this.#ensureInactivityPermissions(guild, channel, {
        deleting: ticket.inactivityReminder?.state === 'sent' && this.store.isAutomaticDeletionEnabled(),
      });
      const latest = await latestHumanMessageSince(channel, Date.parse(ticket.lastActivityAt ?? ticket.createdAt));
      if (latest) ticket = this.#saveActivity(ticket, latest.createdTimestamp);
      ticket = this.#flushPendingActivity(ticket);
      if (!this.store.isAutomaticRemindersEnabled() || this.stopped || inactivityDueAt(ticket) > this.clock()) return {};
      if (ticket.inactivityReminder?.state === 'sent' && !this.store.isAutomaticDeletionEnabled()) {
        // La suppression est désactivée : l’échéance d’une suppression devient
        // une nouvelle échéance de rappel, sans exiger Gérer les salons.
        ticket = this.store.save({ ...ticket, inactivityReminder: null });
      }
      if (ticket.inactivityReminder?.state === 'sent') {
        // Vérifier que l'avertissement est toujours présent et authentique.
        await this.#ensureInactivityPermissions(guild, channel, { deleting: true });
        let reminderMessage;
        try {
          reminderMessage = await channel.messages.fetch({ message: ticket.inactivityReminder.messageId, force: true, cache: false });
        } catch (error) {
          if (!isUnknownMessage(error)) throw error;
        }
        ticket = this.#flushPendingActivity(ticket);
        if (this.stopped || inactivityDueAt(ticket) > this.clock()) return {};
        if (ticket.inactivityReminder?.state === 'sent') {
          if (!reminderMessage) {
            // Sans avertissement visible, prévenir à nouveau et accorder un
            // nouveau délai complet avant toute suppression.
            ticket = this.store.save({ ...ticket, inactivityReminder: null });
          } else if (reminderMessage.id !== ticket.inactivityReminder.messageId
            || reminderMessage.author?.id !== this.botUserId || reminderMessage.author?.bot !== true) {
            throw new Error('Impossible de confirmer le message de rappel avant la fermeture automatique.');
          }
        }
        // Dernière lecture REST aussi proche que possible de la suppression :
        // un événement de message peut arriver en retard par la passerelle.
        const latestAgain = await latestHumanMessageSince(channel, Date.parse(ticket.lastActivityAt ?? ticket.createdAt));
        if (latestAgain) ticket = this.#saveActivity(ticket, latestAgain.createdTimestamp);
        ticket = this.#flushPendingActivity(ticket);
        if (!this.store.isAutomaticRemindersEnabled() || this.stopped || inactivityDueAt(ticket) > this.clock()) return {};
        if (ticket.inactivityReminder?.state === 'sent') {
          if (this.store.isAutomaticDeletionEnabled()) {
            await this.#deleteConfirmed(guild, ticket, channel, this.botUserId, { automatic: true });
            return { deleted: true };
          }
          ticket = this.store.save({ ...ticket, inactivityReminder: null });
        }
        // Une réponse antérieure au dernier contrôle annule l'ancien rappel. En
        // envoyer un nouveau au lieu de supprimer immédiatement le salon.
      }
      await this.#ensureInactivityPermissions(guild, channel);
      ticket = this.#flushPendingActivity(ticket);
      if (!this.store.isAutomaticRemindersEnabled() || this.stopped || inactivityDueAt(ticket) > this.clock()) return {};
      return this.#sendInactivityReminder(channel, ticket);
    });
  }

  async #deleteConfirmed(guild, ticket, channel, actorId, { automatic = false, reason: explicitReason = null } = {}) {
    // Conserver l'intention AVANT l'appel Discord. Après une interruption, on
    // vérifie l'existence du salon au lieu de le supprimer sans confirmation.
    const pending = this.store.save({ ...ticket, pendingDeletion: { actorId, requestedAt: now() } });
    // Ne pas retirer un renommage encore en vol tant que la suppression peut
    // échouer : cela permet de le reprendre sans lancer deux PATCH concurrents.
    try {
      const reason = explicitReason ?? (automatic
        ? `Fermeture automatique du ticket #${ticketNumber(ticket.number)} après inactivité`
        : `Fermeture du ticket #${ticketNumber(ticket.number)} par ${actorId}`);
      await channel.delete(reason);
    } catch (error) {
      if (!isUnknownChannel(error)) {
        let stillExists;
        try {
          stillExists = Boolean(await guild.channels.fetch(ticket.channelId, { force: true }));
        } catch (checkError) {
          if (isUnknownChannel(checkError)) stillExists = false;
          else {
            this.logger.error('Impossible de vérifier une suppression de ticket interrompue :', checkError);
            throw new UserError('Impossible de vérifier la suppression. Prévenez un administrateur avant de réessayer.');
          }
        }
        if (stillExists) {
          this.#clearPendingDeletion(guild, pending);
          this.logger.error('Le salon du ticket n’a pas pu être supprimé :', error);
          throw new UserError('Le salon n’a pas été supprimé. Vérifiez les permissions du bot puis réessayez.');
        }
      }
    }
    // Un éventuel événement ChannelDelete est sérialisé par le même verrou.
    try {
      return { ticket: this.store.remove(ticket.channelId) };
    } finally {
      // Même en cas d'échec disque, Discord a confirmé la disparition du salon.
      this.pendingActivity.delete(ticket.channelId);
      this.names.cancel(ticket.channelId);
      this.#cancelReclassificationRetry(ticket.channelId);
    }
  }

  // Une suppression confirmée ne nécessite pas de restaurer les permissions
  // d'une transition inachevée ; si elle échoue, son journal reste intact.
  async close(guild, channelId, actorId, { expectedCategory } = {}) {
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status === 'closed') throw new UserError('Cet ancien ticket est déjà fermé. Utilisez Supprimer pour retirer son salon.');
      return this.#deleteConfirmed(guild, ticket, channel, actorId);
    }, { restoreTransition: false, allowPendingReclassification: true, expectedCategory });
  }

  async reopen(guild, channelId, actorId, { expectedCategory } = {}) {
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status !== 'closed') throw new UserError('Ce ticket n’est pas fermé.');
      const existing = await this.#findExisting(guild, ticket.ownerId, ticket.type);
      if (existing) throw new UserError('Un autre ticket de ce type est déjà ouvert pour ce membre. Fermez-le avant de rouvrir celui-ci.');
      const saved = ticket.closedPermissions;
      if (!saved || OWNER_WRITE_PERMISSIONS.some((name) => ![true, false, null].includes(saved[name]))) {
        throw new UserError('Les permissions précédentes sont introuvables. Un administrateur doit vérifier ce salon.');
      }
      const next = {
        ...ticket, status: 'waiting', assignedTo: null, progressDetail: null,
        assignmentRevision: (ticket.assignmentRevision ?? 0) + Number(ticket.assignedTo !== null),
        closedAt: null, closedBy: null, closedPermissions: null, updatedAt: now(),
        lastActivityAt: new Date(this.clock()).toISOString(), inactivityReminder: null,
      };
      const before = snapshotOwnerWrites(channel, ticket.ownerId);
      return this.#commitTransition(guild, channel, ticket, next, actorId, { before, after: saved });
    }, { expectedCategory });
  }

  async delete(guild, channelId, actorId, { expectedCategory } = {}) {
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      if (ticket.status !== 'closed') throw new UserError('Utilisez Fermer pour supprimer ce ticket.');
      return this.#deleteConfirmed(guild, ticket, channel, actorId);
    }, { restoreTransition: false, allowPendingReclassification: true, expectedCategory });
  }

  async repair(guild, channelId, { expectedCategory } = {}) {
    return this.#withTicket(guild, channelId, async (ticket, channel) => {
      const repairsRcStaffWorkflow = hasLegacyRcStaffWorkflow(ticket);
      const next = repairsRcStaffWorkflow
        ? {
          ...ticket, status: 'form_sent', assignedTo: null, progressDetail: null,
          // Invalider aussi les boutons standards d’un ancien panneau, même
          // si Discord garde ce message en cache quelque temps.
          assignmentRevision: (ticket.assignmentRevision ?? 0) + Number(ticket.assignedTo !== null),
          resolutionCloseRequest: null, renamePending: true, updatedAt: now(),
        }
        : { ...ticket, renamePending: true };
      this.store.save(next);
      this.names.schedule(guild, channelId, { retryNow: true });

      if (!repairsRcStaffWorkflow) {
        return { message: await this.#refreshPanel(channel, next), repairsRcStaffWorkflow: false };
      }

      try {
        // Comme lors d’une ouverture normale, le panneau est disponible avant
        // les messages de candidature. Ainsi, /ticket-panneau remet en état
        // un ancien RC STAFF ouvert avec le flux standard dans son intégralité.
        const message = await this.#refreshPanel(channel, next);
        await channel.send(ticketGreeting(next));
        await channel.send(rcStaffApplicationForm());
        return { message, repairsRcStaffWorkflow: true };
      } catch (error) {
        this.logger.error('Réparation RC STAFF incomplète :', error);
        // Ne jamais afficher « Formulaire envoyé » si son renvoi a échoué.
        // Conserver les éventuels identifiants du panneau recréé, mais restaurer
        // l’état du workflow pour qu’une nouvelle réparation reste possible.
        try {
          const current = this.store.get(channelId);
          if (current) {
            const rollback = this.store.save({
              ...current, status: ticket.status, assignedTo: ticket.assignedTo,
              progressDetail: ticket.progressDetail, assignmentRevision: ticket.assignmentRevision,
              resolutionCloseRequest: ticket.resolutionCloseRequest,
              renamePending: true, updatedAt: now(),
            });
            this.names.schedule(guild, channelId, { retryNow: true });
            try { await this.#refreshPanel(channel, rollback); }
            catch (panelError) { this.logger.error('Workflow RC STAFF restauré, mais panneau impossible à actualiser :', panelError); }
          }
        } catch (rollbackError) {
          this.logger.error('Impossible de restaurer le workflow RC STAFF après un échec de réparation :', rollbackError);
        }
        throw new UserError('Le panneau a été réparé, mais le formulaire RC STAFF n’a pas pu être renvoyé. Vérifiez les permissions du bot puis relancez /ticket-panneau.');
      }
    }, { expectedCategory });
  }

  async channelDeleted(channel) {
    if (channel.guildId !== this.config.guildId) return;
    this.pendingActivity.delete(channel.id);
    this.names.cancel(channel.id);
    this.#cancelReclassificationRetry(channel.id);
    const ticket = this.store.get(channel.id);
    if (!ticket || ticket.status === 'deleted') return;
    await this.locks.run(slot(ticket.ownerId), () => this.store.remove(channel.id));
  }

  async recoverPendingDeletions(guild) {
    this.#assertGuild(guild);
    for (const stored of this.store.list()) {
      if (stored.status === 'deleted' || !stored.pendingDeletion) continue;
      await this.locks.run(slot(stored.ownerId), async () => {
        const ticket = this.store.get(stored.channelId);
        if (!ticket || ticket.status === 'deleted' || !ticket.pendingDeletion) return;
        const channel = await this.#fetchChannel(guild, ticket);
        // S'il existe encore, l'opération n'est pas reprise sans nouvelle
        // confirmation. S'il n'existe plus, #fetchChannel l'a marqué supprimé.
        if (channel) this.#clearPendingDeletion(guild, ticket);
      });
    }
  }

  async recoverPendingReclassifications(guild) {
    this.#assertGuild(guild);
    for (const stored of this.store.list()) {
      if (stored.status === 'deleted' || !stored.pendingReclassification) continue;
      const retryAt = Date.parse(stored.pendingReclassification.retryAt ?? '');
      const remaining = retryAt - this.clock();
      if (Number.isFinite(retryAt) && remaining > 0) {
        this.#scheduleReclassificationRetry(guild, stored.channelId, remaining);
        continue;
      }
      await this.#retryPendingReclassification(guild, stored.channelId);
    }
  }

  async recoverPendingTransitions(guild) {
    this.#assertGuild(guild);
    for (const stored of this.store.list()) {
      if (stored.status === 'deleted' || !stored.pendingTransition) continue;
      await this.locks.run(slot(stored.ownerId), async () => {
        const ticket = this.store.get(stored.channelId);
        if (!ticket || ticket.status === 'deleted' || !ticket.pendingTransition) return;
        const channel = await this.#fetchChannel(guild, ticket);
        if (channel) await this.#restoreTransition(guild, channel, ticket);
      });
    }
  }

  resumePendingRenames(guild) {
    this.#assertGuild(guild);
    for (const ticket of this.store.list()) {
      if (ticket.status !== 'deleted' && ticket.renamePending && !ticket.pendingTransition) {
        this.names.schedule(guild, ticket.channelId);
      }
    }
  }

  // Une suppression manuelle pendant l'arrêt du bot ne déclenche aucun événement.
  // Une seule liste suffit pour les salons présents ; vérifier chaque absence par
  // son ID avant d'effacer les notes, car une perte d'accès n'est pas une suppression.
  async reconcileMissingChannels(guild) {
    this.#assertGuild(guild);
    const tickets = this.store.list().filter((ticket) => ticket.status !== 'deleted');
    if (!tickets.length || this.stopped) return;
    let channels;
    // Ne pas appliquer au cache une liste qui pourrait être antérieure à une
    // modification de permissions effectuée en parallèle sur un ticket actif.
    try { channels = await guild.channels.fetch(undefined, { cache: false }); }
    catch (error) {
      this.logger.error('Impossible de vérifier les salons des tickets au démarrage :', error);
      return;
    }
    for (const stored of tickets) {
      if (this.stopped) return;
      if (channels.has(stored.channelId)) continue;
      try {
        await this.locks.run(slot(stored.ownerId), async () => {
          const ticket = this.store.get(stored.channelId);
          if (!ticket || ticket.status === 'deleted' || this.stopped) return;
          await this.#fetchChannel(guild, ticket);
        });
      } catch (error) {
        this.logger.error(`Impossible de vérifier le salon du ticket #${ticketNumber(stored.number)} :`, error);
      }
    }
  }

  // Les anciens panneaux gagnent les nouveaux boutons sans intervention manuelle.
  // La tâche est lancée en arrière-plan, séquentiellement et sous les mêmes verrous
  // que les actions, afin de ne pas écraser un statut modifié entre-temps.
  async refreshOutdatedPanels(guild) {
    this.#assertGuild(guild);
    const mustRefresh = (ticket) => (ticket.panelVersion ?? 0) < TICKET_PANEL_VERSION
      // Certains panneaux RC STAFF ont été marqués à tort avec la version
      // courante pendant les précédents déploiements. Les réécrire au démarrage
      // garantit que leur statut et leurs boutons reflètent le workflow stocké.
      || isRcStaffWorkflowTicket(ticket);
    for (const stored of this.store.list()) {
      if (this.stopped) return;
      if (stored.status === 'deleted' || !mustRefresh(stored)) continue;
      try {
        await this.locks.run(slot(stored.ownerId), async () => {
          let ticket = this.store.get(stored.channelId);
          if (this.stopped || !ticket || ticket.status === 'deleted' || ticket.pendingReclassification
            || !mustRefresh(ticket)) return;
          const channel = await this.#fetchChannel(guild, ticket);
          if (!channel || this.stopped) return;
          if (ticket.pendingTransition) ticket = await this.#restoreTransition(guild, channel, ticket);
          if (mustRefresh(ticket)) await this.#refreshPanel(channel, ticket);
        });
      } catch (error) {
        // Un salon inaccessible ne doit pas empêcher la mise à jour des autres.
        this.logger.error(`Impossible de mettre à jour le panneau du ticket #${ticketNumber(stored.number)} :`, error);
      }
    }
  }

  stop() {
    this.stopped = true;
    this.pendingActivity.clear();
    this.names.stop();
    for (const channelId of [...this.reclassificationTimers.keys()]) this.#cancelReclassificationRetry(channelId);
  }

  // Enregistrer tous les rôles potentiellement touchés AVANT de modifier Discord.
  // Après une interruption, même si la configuration change encore, on peut
  // retirer les accès partiels et réappliquer exactement les rôles désirés.
  async syncConfiguredRoles(guild) {
    this.#assertGuild(guild);
    for (const stored of this.store.list()) {
      if (stored.status === 'deleted') continue;
      const desired = this.config.staffRolesByType[stored.type];
      const oldSet = new Set(stored.staffRoleIds);
      const newSet = new Set(desired);
      const differs = oldSet.size !== newSet.size || [...oldSet].some((id) => !newSet.has(id));
      if (!differs && !stored.roleSyncPending) continue;
      await this.locks.run(slot(stored.ownerId), async () => {
        const ticket = this.store.get(stored.channelId);
        if (!ticket || ticket.status === 'deleted') return;
        if (ticket.pendingReclassification) throw new Error('Un changement de catégorie doit être repris avant la synchronisation des rôles.');
        const channel = await this.#fetchChannel(guild, ticket);
        if (!channel) return;
        const candidates = [...new Set([...ticket.staffRoleIds, ...(ticket.roleSyncPending ?? []), ...desired])];
        this.store.save({ ...ticket, roleSyncPending: candidates });
        for (const roleId of candidates) {
          if (!newSet.has(roleId) && channel.permissionOverwrites.cache.has(roleId)) {
            await channel.permissionOverwrites.delete(roleId, 'Mise à jour des rôles de tickets');
          }
        }
        for (const roleId of desired) {
          await channel.permissionOverwrites.edit(roleId, STAFF_ACCESS, {
            type: OverwriteType.Role, reason: 'Mise à jour des rôles de tickets',
          });
        }
        const next = { ...ticket, staffRoleIds: [...desired], roleSyncPending: null };
        this.store.save(next);
        try { await this.#refreshPanel(channel, next); }
        catch (error) { this.logger.error('Rôles mis à jour, mais panneau non actualisé :', error); }
      });
    }
  }
}

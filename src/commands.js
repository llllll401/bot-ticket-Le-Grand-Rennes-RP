import { PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { TICKET_TYPES } from './catalog.js';

export const AUTOMATIC_DELETION_CONTROL_USER_ID = '1239641924407660604';

export const commands = [
  new SlashCommandBuilder()
    .setName('panneau-tickets')
    .setDescription('Installer le panneau de création de tickets dans ce salon.')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder()
    .setName('ticket-panneau')
    .setDescription('Réparer le panneau, le nom et le workflow du ticket actuel.'),
  new SlashCommandBuilder()
    .setName('ticket-prendre')
    .setDescription('Prendre ou reprendre le ticket actuel.'),
  new SlashCommandBuilder()
    .setName('ticket-fermer')
    .setDescription('Fermer le ticket actuel et supprimer son salon après confirmation.'),
  new SlashCommandBuilder()
    .setName('suppression-automatique')
    .setDescription('Activer ou désactiver la suppression automatique des tickets inactifs.')
    .addBooleanOption((option) => option
      .setName('activer')
      .setDescription('Désactivez pour envoyer des rappels répétés à la place des suppressions.')
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName('rappels-automatiques')
    .setDescription('Activer ou désactiver les rappels automatiques des tickets inactifs.')
    .addBooleanOption((option) => option
      .setName('activer')
      .setDescription('Désactivez pour suspendre les rappels et les suppressions automatiques.')
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName('recrutement-staff')
    .setDescription('Ouvrir ou fermer la création des tickets de recrutement staff.')
    .addBooleanOption((option) => option
      .setName('activer')
      .setDescription('Désactivez pour empêcher la création de nouveaux tickets RC STAFF.')
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName('tickets')
    .setDescription('Consulter les tickets accessibles à votre équipe.')
    .addStringOption((option) => option
      .setName('statut')
      .setDescription('Filtrer par statut (tickets ouverts par défaut).')
      .addChoices(
        { name: 'Tous les tickets ouverts', value: 'active' },
        { name: '📝 Formulaire envoyé (RC STAFF)', value: 'form_sent' },
        { name: '🔎 En étude (RC STAFF)', value: 'review' },
        { name: '✅ Accepté oral (RC STAFF)', value: 'oral_accepted' },
        { name: '❌ Refusé oral (RC STAFF)', value: 'oral_refused' },
        { name: '🔴 En attente', value: 'waiting' },
        { name: '🟠 Pris en charge', value: 'claimed' },
        { name: '🟡 En cours', value: 'progress' },
        { name: '🟢 Traités', value: 'resolved' },
        { name: '⚫ Anciens tickets fermés', value: 'closed' },
        { name: 'Ouverts et anciens fermés', value: 'all' },
      ))
    .addStringOption((option) => option
      .setName('categorie')
      .setDescription('Filtrer par type de ticket.')
      .addChoices(TICKET_TYPES.map((type) => ({ name: type.label, value: type.key }))))
    .addUserOption((option) => option
      .setName('responsable')
      .setDescription('Afficher les tickets attribués à cette personne.'))
    .addBooleanOption((option) => option
      .setName('mes_tickets')
      .setDescription('Afficher uniquement les tickets qui vous sont attribués.'))
    .addBooleanOption((option) => option
      .setName('sans_responsable')
      .setDescription('Afficher les tickets qui ne sont attribués à personne.'))
    .addStringOption((option) => option
      .setName('priorite')
      .setDescription('Filtrer selon la priorité du ticket.')
      .addChoices(
        { name: '🚨 Urgente', value: 'urgent' },
        { name: 'Normale', value: 'normal' },
      )),
];

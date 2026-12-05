import { Client, Events, GatewayIntentBits } from 'discord.js';
import { commands } from './commands.js';
import { loadConfigFile } from './config.js';
import { createInteractionHandler, createMessageHandler } from './interactions.js';
import { leaveUnauthorizedGuild, leaveUnauthorizedGuilds } from './guild-access.js';
import { InactivityMonitor } from './inactivity.js';
import { rejectChannelRenameRateLimit } from './name-sync.js';
import { validateGuildConfiguration } from './permissions.js';
import { registerGuildCommands } from './register.js';
import { TicketStore } from './store.js';
import { TicketService } from './ticket-service.js';

async function main() {
  const config = loadConfigFile();
  const store = new TicketStore(config.dataFile, config.guildId);
  // L’intent privilégié Message Content sert uniquement à reconnaître la
  // commande staff !resolve, sans enregistrer le contenu des conversations.
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    rest: { rejectOnRateLimit: rejectChannelRenameRateLimit },
  });
  let service = null;
  let handleInteraction = null;
  let handleMessage = null;
  let inactivityMonitor = null;

  client.on(Events.Error, (error) => console.error('Erreur du client Discord :', error));
  client.on(Events.GuildCreate, (guild) => {
    // Quitte immédiatement un serveur ajouté après l’initialisation du bot.
    void leaveUnauthorizedGuild(guild, config.guildId);
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (handleInteraction) void handleInteraction(interaction);
  });
  client.on(Events.ChannelDelete, (channel) => {
    if (service) void service.channelDeleted(channel).catch((error) => console.error('Erreur lors du suivi d’un salon supprimé :', error));
  });
  client.on(Events.MessageCreate, (message) => {
    if (service) {
      void service.recordMessageActivity(message).catch((error) => console.error('Erreur lors du suivi de l’activité d’un ticket :', error));
      if (handleMessage) void handleMessage(message);
    }
  });

  client.once(Events.ClientReady, async (readyClient) => {
    try {
      // Couvre les serveurs auxquels le bot appartenait déjà avant ce démarrage.
      await leaveUnauthorizedGuilds(readyClient.guilds.cache.values(), config.guildId);
      const guild = await readyClient.guilds.fetch(config.guildId);
      await validateGuildConfiguration(guild, config);
      service = new TicketService({ config, store, botUserId: readyClient.user.id });
      await service.recoverPendingDeletions(guild);
      await service.recoverPendingTransitions(guild);
      await service.recoverPendingReclassifications(guild);
      await service.syncConfiguredRoles(guild);
      service.resumePendingRenames(guild);
      await registerGuildCommands(guild, commands);
      handleInteraction = createInteractionHandler({ config, service });
      handleMessage = createMessageHandler({ config, service });
      inactivityMonitor = new InactivityMonitor({ guild, service });
      inactivityMonitor.start();
      void service.reconcileMissingChannels(guild)
        .then(() => service.refreshOutdatedPanels(guild))
        .catch((error) => console.error('Vérification des tickets ou mise à jour des anciens panneaux impossible :', error));
      console.log(`Bot connecté en tant que ${readyClient.user.tag}. Serveur autorisé : ${config.guildId}.`);
      console.log('Utilisez /panneau-tickets dans le salon où publier le menu.');
    } catch (error) {
      // Certains objets d’erreur Discord/Node n’ont pas de `message` exploitable.
      // Journaliser l’objet complet conserve le code, la pile et les détails API.
      console.error('Initialisation impossible :', error);
      process.exitCode = 1;
      inactivityMonitor?.stop();
      service?.stop();
      await readyClient.destroy();
    }
  });

  const shutdown = async () => {
    console.log('Arrêt du bot…');
    inactivityMonitor?.stop();
    service?.stop();
    await client.destroy();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  try {
    await client.login(config.token);
  } catch (error) {
    await client.destroy();
    throw error;
  }
}

main().catch((error) => {
  console.error('Démarrage impossible :', error);
  process.exitCode = 1;
});

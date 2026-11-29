export async function leaveUnauthorizedGuild(guild, authorizedGuildId, logger = console) {
  if (!guild || guild.id === authorizedGuildId) return false;

  try {
    await guild.leave();
    logger.log(`Bot retiré du serveur non autorisé : ${guild.id}.`);
    return true;
  } catch (error) {
    logger.error(`Impossible de retirer le bot du serveur non autorisé ${guild.id} :`, error);
    return false;
  }
}

export async function leaveUnauthorizedGuilds(guilds, authorizedGuildId, logger = console) {
  const results = await Promise.all(
    [...guilds].map((guild) => leaveUnauthorizedGuild(guild, authorizedGuildId, logger)),
  );
  return results.filter(Boolean).length;
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { leaveUnauthorizedGuild, leaveUnauthorizedGuilds } from '../src/guild-access.js';

const AUTHORIZED_GUILD = '100000000000000001';
const OTHER_GUILD = '100000000000000002';
const ANOTHER_GUILD = '100000000000000003';

function logger() {
  return {
    messages: [],
    errors: [],
    log(...args) { this.messages.push(args); },
    error(...args) { this.errors.push(args); },
  };
}

test('le bot quitte tous les serveurs non autorisés, mais jamais le serveur configuré', async () => {
  const events = logger();
  const leaves = [];
  const guilds = [
    { id: AUTHORIZED_GUILD, leave: async () => leaves.push(AUTHORIZED_GUILD) },
    { id: OTHER_GUILD, leave: async () => leaves.push(OTHER_GUILD) },
    { id: ANOTHER_GUILD, leave: async () => leaves.push(ANOTHER_GUILD) },
  ];

  assert.equal(await leaveUnauthorizedGuilds(guilds, AUTHORIZED_GUILD, events), 2);
  assert.deepEqual(leaves, [OTHER_GUILD, ANOTHER_GUILD]);
  assert.equal(events.messages.length, 2);
  assert.equal(events.errors.length, 0);
});

test('un échec pour quitter un serveur non autorisé est journalisé sans interrompre le bot', async () => {
  const events = logger();
  const failure = new Error('Discord indisponible');
  const guild = { id: OTHER_GUILD, leave: async () => { throw failure; } };

  assert.equal(await leaveUnauthorizedGuild(guild, AUTHORIZED_GUILD, events), false);
  assert.deepEqual(events.errors, [[`Impossible de retirer le bot du serveur non autorisé ${OTHER_GUILD} :`, failure]]);
});

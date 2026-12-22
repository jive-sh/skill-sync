import path from 'node:path';

/**
 * Where this machine keeps its Discord bot's token, beside its other credentials and apart from the settings: the dashboard
 * sends it there, and whoever can read it can act as the bot.
 */
export const botTokenFile = (home: string): string => path.join(home, '.jive', 'comment-watch-discord-token');

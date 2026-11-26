import { REST, Routes, InteractionContextType, PermissionFlagsBits } from 'discord.js';
import 'dotenv/config';
console.log('Token exists:', !!process.env.DISCORD_TOKEN);
console.log('Client ID exists:', !!process.env.DISCORD_CLIENT_ID);
const commands = [
  {
    name: 'whitelist-panel',
    description: 'Post the whitelist button in this channel',
    contexts: [InteractionContextType.Guild], // the handler needs guild roles, so no DMs
    default_member_permissions: PermissionFlagsBits.ManageGuild.toString(), // admins only
  },
];

const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

(async () => {
  try {
    console.log('🔄 Registering slash commands...');

      await rest.put(
          Routes.applicationCommands(process.env.DISCORD_CLIENT_ID),
      { body: commands },
    );
    console.log(commands);
    console.log('✅ Slash commands registered successfully!');
  } catch (error) {
    console.error('❌ Error registering commands:', error);
  }
})();



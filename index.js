import 'dotenv/config';
import {
    Client,
    GatewayIntentBits,
    Events,
    ActivityType,
    PresenceUpdateStatus,
    MessageFlags,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    LabelBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
} from 'discord.js';
import {Rcon} from 'rcon-client';

const status_array = ['Waiting...', 'Lurking...', 'Sleeping...', 'Bouncing...'];
// Comma-separated; when several are live, the status switches between them every check
const twitchUsers = (process.env.TWITCH_USER ?? '').split(',').map(u => u.trim().toLowerCase()).filter(Boolean);
const CHECK_INTERVAL_MS = 10_000; // 6 Twitch requests a minute, far below its 800/min limit
// Only these servers may use the whitelist, so nobody can invite the bot elsewhere and whitelist themselves
const ALLOWED_GUILD_IDS = new Set((process.env.ALLOWED_GUILD_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean));
if (ALLOWED_GUILD_IDS.size === 0) {
    console.warn('ALLOWED_GUILD_IDS is empty: the whitelist is blocked in every server');
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent, // privileged: must be enabled in the Developer Portal
    ],
});

//  Twitch
let twitchToken = null;

async function getAppAccessToken() {
    console.log('Fetching Twitch token...');
    const res = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: {'Content-Type': 'application/x-www-form-urlencoded'},
        body: new URLSearchParams({
            client_id: process.env.TWITCH_CLIENT_ID,
            client_secret: process.env.TWITCH_TOKEN,
            grant_type: 'client_credentials',
        }),
    });
    if (!res.ok) {
        throw new Error(`Twitch auth failed: ${res.status} ${await res.text()}`);
    }
    const data = await res.json();
    twitchToken = data.access_token;
    console.log('Twitch authenticated');
}

// Returns the live streams from TWITCH_USER, in list order
async function getLiveStreams(retry = true) {
    if (twitchUsers.length === 0) return []; // without user_login Twitch would return random top streams
    if (!twitchToken) await getAppAccessToken();
    // shortcut: Twitch accepts at most 100 logins per request, split the list if it ever grows past that
    const query = new URLSearchParams([...twitchUsers.map(u => ['user_login', u]), ['first', '100']]);
    const res = await fetch(`https://api.twitch.tv/helix/streams?${query}`, {
        headers: {
            'Client-Id': process.env.TWITCH_CLIENT_ID,
            'Authorization': `Bearer ${twitchToken}`,
        },
    });

    // Token expired or revoked: fetch a new one and try once more
    if (res.status === 401 && retry) {
        twitchToken = null;
        return getLiveStreams(false);
    }
    if (!res.ok) {
        throw new Error(`Twitch stream lookup failed: ${res.status} ${await res.text()}`);
    }

    const {data = []} = await res.json();
    // Twitch returns streams in its own order; sorting by our list keeps the rotation stable
    return twitchUsers.map(u => data.find(s => s.user_login.toLowerCase() === u)).filter(Boolean);
}

//  Discord
let rotation = 0;

async function updatePresence() {
    let liveStreams;
    try {
        liveStreams = await getLiveStreams();
    } catch (error) {
        console.error('Twitch check failed:', error.message);
        return; // keep the current presence, try again next interval
    }

    if (liveStreams.length > 0) {
        const streamData = liveStreams[rotation++ % liveStreams.length];
        client.user.setPresence({
            activities: [{
                name: `${streamData.user_name} - ${streamData.game_name}`,
                type: ActivityType.Streaming,
                url: `https://twitch.tv/${streamData.user_login}`,
            }],
            status: PresenceUpdateStatus.Online,
        });
        console.log(`${streamData.user_name} is live`);
        return;
    }

    const status = status_array[Math.floor(Math.random() * status_array.length)];
    client.user.setPresence({
        activities: [{name: status, type: ActivityType.Playing}],
        status: PresenceUpdateStatus.Idle,
    });
    console.log(`${twitchUsers.join(', ') || 'Niemand'} offline. Status changed to ${status}`);
}

client.once(Events.ClientReady, (c) => {
    console.log(`Bot is online as ${c.user.tag}`);
    c.user.setPresence({
        activities: [{name: 'Booting up...', type: ActivityType.Playing}],
        status: PresenceUpdateStatus.Idle,
    });

    updatePresence();
    setInterval(updatePresence, CHECK_INTERVAL_MS);
});

client.on(Events.MessageCreate, async (message) => {
    // Ignore messages from bots
    if (message.author.bot) return;

    // Simple ping command
    if (message.content === '!ping') {
        await message.reply('Pong!');
    }
});

//  Whitelist
const REQUIRED_ROLE = 'Twitch Subscriber';
const WHITELIST_ROLE = 'Whitelisted';

async function whitelistAdd(username) {
    const rcon = await Rcon.connect({
        host: process.env.RCON_HOST,
        port: parseInt(process.env.RCON_PORT, 10),
        password: process.env.RCON_PASSWORD,
    });
    try {
        return (await rcon.send(`whitelist add ${username}`)).toLowerCase();
    } finally {
        await rcon.end();
    }
}

async function handleWhitelistSubmit(interaction) {
    const ephemeral = (content) => interaction.reply({content, flags: MessageFlags.Ephemeral});

    const username = interaction.fields.getTextInputValue('minecraft-username').trim();
    // Also the guard against RCON command injection: only plain names reach the server
    if (!/^[a-zA-Z0-9_]{3,16}$/.test(username)) {
        return ephemeral('Username ungültig!');
    }

    let role = interaction.guild.roles.cache.find(r => r.name === WHITELIST_ROLE);
    if (!role) {
        try {
            role = await interaction.guild.roles.create({
                name: WHITELIST_ROLE,
                reason: 'Automatisch erstellte Rolle für Whitelisting (Morningstar)',
            });
            console.log('Missing role. Role created!');
        } catch (error) {
            console.error('Role creation failed:', error);
            return ephemeral('Erstellen der Rolle fehlgeschlagen. Überprüfe die Permissions!');
        }
    }

    if (interaction.member.roles.cache.has(role.id)) {
        return ephemeral('Du hast bereits einen Account gewhitelisted');
    }

    let response;
    try {
        response = await whitelistAdd(username);
    } catch (error) {
        console.error('RCON error:', error);
        return ephemeral('Verbindung zum Server fehlgeschlagen.\nVersuche es in ein paar Minuten erneut oder melde dich beim Server-Team');
    }
    console.log(`RCON: ${response}`);

    if (response.includes('already whitelisted')) {
        return ephemeral('Dieser Username ist bereits auf der Whitelist');
    }
    if (response.includes('does not exist')) {
        return ephemeral('User nicht gefunden!\nBist du sicher, dass der Username richtig ist?');
    }
    if (response.includes('added') && response.includes('whitelist')) {
        await interaction.member.roles.add(role);
        await interaction.reply({
            content: `${username} wurde zur Whitelist hinzugefügt!`,
            flags: MessageFlags.SuppressNotifications,
        });
        return movePanelToBottom(interaction);
    }
    return ephemeral('Etwas ist schief gelaufen! Bitte versuche es in ein paar Minuten erneut!');
}

function showWhitelistModal(interaction) {
    if (!interaction.member.roles.cache.some(role => role.name === REQUIRED_ROLE)) {
        return interaction.reply({
            content: 'Du hast nicht die nötige Rolle, um dich zu whitelisten!',
            flags: MessageFlags.Ephemeral,
        });
    }

    const usernameInput = new TextInputBuilder()
        .setCustomId('minecraft-username')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('Gib deinen Minecraft-Namen hier ein')
        .setRequired(true)
        .setMinLength(3)
        .setMaxLength(16);

    const modal = new ModalBuilder()
        .setCustomId('whitelist-modal')
        .setTitle('Minecraft Whitelist')
        .addLabelComponents(new LabelBuilder()
            .setLabel('Minecraft Username')
            .setTextInputComponent(usernameInput));

    return interaction.showModal(modal);
}

// Posts the permanent message with the button. The button keeps working after restarts,
// because clicks are matched by its customId, not by the message.
const WHITELIST_PANEL = {
    content: `**Minecraft Whitelist**\nDu hast die Rolle **${REQUIRED_ROLE}**? Klick auf den Button und gib deinen Minecraft-Namen ein.`,
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder()
        .setCustomId('whitelist-open')
        // Discord buttons have one fixed height; a longer label and an emoji are the only way to make it bigger
        .setLabel('Jetzt für die Minecraft-Whitelist anmelden')
        .setEmoji('⛏️')
        .setStyle(ButtonStyle.Success))],
};

async function postWhitelistPanel(interaction) {
    await interaction.channel.send(WHITELIST_PANEL);
    return interaction.reply({content: 'Whitelist-Button gepostet.', flags: MessageFlags.Ephemeral});
}

// Keeps the button the latest message: the success log just pushed it up, so move it below.
// shortcut: two people submitting at the same moment can leave two buttons; delete the extra by hand.
async function movePanelToBottom(interaction) {
    try {
        await interaction.message?.delete(); // the panel message whose button opened this modal
        await interaction.channel.send(WHITELIST_PANEL);
    } catch (error) {
        console.error('Moving the whitelist button failed:', error);
    }
}

client.on(Events.InteractionCreate, async (interaction) => {
    if (!ALLOWED_GUILD_IDS.has(interaction.guildId)) {
        console.warn(`Blocked interaction from guild ${interaction.guildId} by ${interaction.user.tag}`);
        if (!interaction.isRepliable()) return;
        return interaction.reply({
            content: 'Dieser Bot ist auf diesem Server nicht freigeschaltet.',
            flags: MessageFlags.Ephemeral,
        });
    }
    if (interaction.isButton() && interaction.customId === 'whitelist-open') {
        return showWhitelistModal(interaction);
    }
    if (interaction.isModalSubmit() && interaction.customId === 'whitelist-modal') {
        return handleWhitelistSubmit(interaction);
    }
    if (interaction.isChatInputCommand() && interaction.commandName === 'whitelist-panel') {
        return postWhitelistPanel(interaction);
    }
});

client.login(process.env.DISCORD_TOKEN);

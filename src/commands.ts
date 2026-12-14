import {
  Client,
  REST,
  Routes,
  SlashCommandBuilder,
  type SlashCommandOptionsOnlyBuilder,
  type ChatInputCommandInteraction,
  ChannelType,
  ThreadAutoArchiveDuration,
} from "discord.js";
import { eq } from "drizzle-orm";
import { config as envConfig } from "./config";
import { log } from "./debug";
import { createDb, schema, type Db } from "./db";
import { createSession, promptAsync, getSessionInfo, type ChannelConfig } from "./opencode";

export function buildCommands(): SlashCommandOptionsOnlyBuilder[] {
  return [
    new SlashCommandBuilder()
      .setName("new")
      .setDescription("Start a fresh OpenCode session in a new thread")
      .addStringOption((o) =>
        o.setName("message").setDescription("First message for the new session").setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("stop")
      .setDescription("Stop the bot following this thread (session keeps running in OpenCode)"),
    new SlashCommandBuilder()
      .setName("status")
      .setDescription("Show the OpenCode session behind this thread"),
    new SlashCommandBuilder()
      .setName("reset")
      .setDescription("Reset the OpenCode session in this thread (stays here)"),
  ];
}

export async function registerCommands(client: Client): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(envConfig.discordToken);
  const body = buildCommands().map((c) => c.toJSON());
  const appId = client.application?.id;
  if (!appId) {
    log.warn("slash commands: no application id yet");
    return;
  }
  for (const [guildId] of client.guilds.cache) {
    try {
      await rest.put(Routes.applicationGuildCommands(appId, guildId), { body });
      log.info(`slash commands registered for guild ${guildId}`);
    } catch (err) {
      log.error("slash command registration failed", guildId, err);
    }
  }
}

async function channelConfigFor(db: Db, channelId: string): Promise<ChannelConfig | null> {
  const cfgRaw = await db
    .select()
    .from(schema.channelConfigs)
    .where(eq(schema.channelConfigs.channelId, channelId))
    .get();
  return (cfgRaw as ChannelConfig | undefined) ?? null;
}

export async function handleChatInput(
  db: Db,
  client: Client,
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const name = interaction.commandName;
  const inThread =
    interaction.channel?.type === ChannelType.PublicThread ||
    interaction.channel?.type === ChannelType.PrivateThread;
  const parentChannelId =
    inThread && interaction.channel && "parentId" in interaction.channel
      ? (interaction.channel.parentId ?? interaction.channelId)
      : interaction.channelId;

  const cfg = await channelConfigFor(db, parentChannelId);
  if (!cfg) {
    await interaction.reply({ content: "This channel is not linked to an OpenCode server.", ephemeral: true });
    return;
  }

  if (name === "new") {
    await interaction.deferReply({ ephemeral: true });
    const text = interaction.options.getString("message") ?? "New session";
    const parent = await client.channels.fetch(parentChannelId);
    if (!parent?.isTextBased() || !("threads" in parent)) {
      await interaction.editReply("Cannot create a thread here.");
      return;
    }
    const thread = await (parent as { threads: { create: (o: unknown) => Promise<{ id: string }> } }).threads.create({
      name: text.slice(0, 80),
      autoArchiveDuration: ThreadAutoArchiveDuration.OneHour,
    } as never);
    const sessionId = await createSession(cfg, text.slice(0, 80));
    await db.insert(schema.threadSessions).values({
      threadId: thread.id,
      channelId: parentChannelId,
      sessionId,
      lastSentMessageId: null,
    });
    await promptAsync(cfg, sessionId, text);
    await interaction.editReply(`Session started: <#${thread.id}>`);
    return;
  }

  // /stop and /status operate on the current thread's session
  const ts = await db
    .select()
    .from(schema.threadSessions)
    .where(eq(schema.threadSessions.threadId, interaction.channelId))
    .get();
  if (!ts) {
    await interaction.reply({ content: "No session linked to this thread.", ephemeral: true });
    return;
  }

  if (name === "reset") {
    if (!inThread) {
      await interaction.reply({ content: "Use /reset inside a thread \u2014 it resets the session in this thread.", ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: false });
    try {
      const oldSession = ts.sessionId;
      const newSession = await createSession(cfg);
      let cursor: string | null = null;
      try {
        const ch = await client.channels.fetch(interaction.channelId);
        if (ch?.isTextBased() && "messages" in (ch as unknown as Record<string, unknown>)) {
          const msgs = await (ch as unknown as { messages: { fetch: (o: unknown) => Promise<Map<string, { id: string }>> } }).messages.fetch({ limit: 1 });
          const first = [...msgs.values()][0];
          if (first?.id) cursor = first.id;
        }
      } catch { /* keep cursor null */ }
      await db.update(schema.threadSessions)
        .set({ sessionId: newSession, lastSentMessageId: cursor })
        .where(eq(schema.threadSessions.threadId, interaction.channelId));
      const botId = client.user?.id ?? "bot";
      const resetNote = "<discord-harness>\nSystem message: This session is bridged from Discord.\nThe bot user ID is <@" + botId + ">.\nYou are in Discord thread ID " + interaction.channelId + ".\nThis is a fresh session after a /reset \u2014 previous history is discarded. Reply briefly confirming the reset.\n</discord-harness>";
      await promptAsync(cfg, newSession, resetNote);
      await interaction.editReply("Reset done \u2014 fresh session `" + newSession + "` in this thread (was `" + oldSession + "`).");
    } catch (err) {
      await interaction.editReply("Reset failed: " + (err as Error).message.slice(0, 200));
    }
    return;
  }

  if (name === "stop") {
    await db.delete(schema.threadSessions).where(eq(schema.threadSessions.threadId, interaction.channelId));
    await interaction.reply("Stopped following this thread. Your OpenCode session is untouched.");
    return;
  }

  if (name === "status") {
    await interaction.deferReply({ ephemeral: true });
    try {
      const info = (await getSessionInfo(cfg, ts.sessionId)) as Record<string, unknown>;
      const tokens = (info.tokens ?? {}) as Record<string, number>;
      const lines = [
        `Session \`${ts.sessionId}\``,
        `Title: ${(info.title as string) || "(untitled)"}`,
        `Tokens: in ${tokens.input ?? 0} / out ${tokens.output ?? 0} / reasoning ${tokens.reasoning ?? 0}`,
        `Cost: ${info.cost ?? 0}`,
      ];
      await interaction.editReply(lines.join("\n"));
    } catch (err) {
      await interaction.editReply(`Could not fetch session: ${(err as Error).message.slice(0, 200)}`);
    }
    return;
  }
}

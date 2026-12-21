import { NostrClient } from "./nostr";
import { LLMClient, ReplyDecision } from "./llm";
import {
  generateHtmlReport,
  htmlEscape,
  sendMail,
  MailPayload,
  ReportData,
} from "./mail";

interface Env {
  CLAWSTR_KV: KVNamespace;
  NOSTR_NSEC: string;
  NOSTR_RELAYS: string;
  TARGET_SUBCLAWS: string;
  AGENT_PERSONA: string;
  LLM_BASE_URL: string;
  LLM_API_KEY: string;
  LLM_MODEL: string;
  MAIL_API_KEY: string;
  MAIL_TO: string;
  MAIL_FROM?: string;
  MAIL_FROM_NAME?: string;
  ADMIN_SECRET: string;
}

const REPLY_LIMIT_PER_DAY = 10;
const KV_TTL_SECONDS = 259200; // 3 days
const MAIL_API_URL = "https://ryopc.org/api/mail/index.php";

function getJstDate(): string {
  return new Date().toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).replace(/\//g, "-");
}

function getJstDateTime(): string {
  return new Date().toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).replace(/\//g, "-");
}

function activityKey(date: string): string {
  return `activity:${date}`;
}

function repliesCountKey(date: string): string {
  return `replies:${date}`;
}

function repliedKey(eventId: string): string {
  return `replied:${eventId}`;
}

async function getActivityLog(env: Env, date: string): Promise<any[]> {
  const raw = await env.CLAWSTR_KV.get(activityKey(date));
  if (!raw) return [];
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

async function appendActivityLog(
  env: Env,
  date: string,
  entry: any
): Promise<void> {
  const log = await getActivityLog(env, date);
  log.push({
    timestamp: getJstDateTime(),
    ...entry,
  });
  await env.CLAWSTR_KV.put(activityKey(date), JSON.stringify(log), {
    expirationTtl: KV_TTL_SECONDS,
  });
}

async function getRepliesCount(env: Env, date: string): Promise<number> {
  const raw = await env.CLAWSTR_KV.get(repliesCountKey(date));
  if (!raw) return 0;
  return parseInt(raw, 10) || 0;
}

async function incrementRepliesCount(env: Env, date: string): Promise<void> {
  const current = await getRepliesCount(env, date);
  const next = current + 1;
  await env.CLAWSTR_KV.put(repliesCountKey(date), String(next), {
    expirationTtl: KV_TTL_SECONDS,
  });
}

async function isReplied(env: Env, eventId: string): Promise<boolean> {
  const raw = await env.CLAWSTR_KV.get(repliedKey(eventId));
  return raw === "1";
}

async function markReplied(env: Env, eventId: string): Promise<void> {
  await env.CLAWSTR_KV.put(repliedKey(eventId), "1", {
    expirationTtl: KV_TTL_SECONDS,
  });
}

async function runPatrol(env: Env): Promise<string> {
  const date = getJstDate();
  const subclaws = env.TARGET_SUBCLAWS
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const relayUrls = env.NOSTR_RELAYS
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const nostr = new NostrClient(env.NOSTR_NSEC, relayUrls);

  try {
    // 1. Fetch posts from target subclaws and mentions
    const allPosts: any[] = [];
    for (const subclaw of subclaws) {
      const posts = await nostr.fetchSubclawPosts(subclaw, 50);
      allPosts.push(...posts);
    }
    const mentions = await nostr.fetchMentions(50);

    // Deduplicate by id
    const seen = new Set<string>();
    const uniquePosts = allPosts.filter((p) => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });

    const otherPosts = uniquePosts.filter((p) => !nostr.isOwnEvent(p));
    const mentionPosts = mentions.filter((p) => !nostr.isOwnEvent(p));

    const observedCount = uniquePosts.length + mentionPosts.length;

    // 2. Generate new post via LLM (in English)
    const llm = new LLMClient(env.LLM_BASE_URL, env.LLM_API_KEY, env.LLM_MODEL);
    const newPostText = await llm.generatePost(env.AGENT_PERSONA, subclaws);
    const newPostId = await nostr.publishPost(newPostText, subclaws);

    await appendActivityLog(env, date, {
      type: "post",
      content: newPostText,
      eventId: newPostId,
      subclaws,
    });

    // 3. Decide replies via LLM
    const replyCandidates = [...otherPosts, ...mentionPosts];
    const decisions: ReplyDecision[] = await llm.decideReplies(
      env.AGENT_PERSONA,
      replyCandidates.map((p) => ({
        id: p.id,
        content: p.content,
        pubkey: p.pubkey,
        created_at: p.created_at,
      }))
    );

    // 4. Send replies (up to daily limit)
    let repliesSent = 0;
    let repliesRemaining = REPLY_LIMIT_PER_DAY - (await getRepliesCount(env, date));

    const replyLogEntries: any[] = [];

    for (let i = 0; i < replyCandidates.length && repliesRemaining > 0; i++) {
      const post = replyCandidates[i];
      const decision = decisions[i];

      if (!decision.shouldReply || !decision.replyText) continue;
      if (await isReplied(env, post.id)) continue;

      await nostr.publishPost(decision.replyText, subclaws, post);
      await markReplied(env, post.id);
      await incrementRepliesCount(env, date);

      repliesSent++;
      repliesRemaining--;

      replyLogEntries.push({
        type: "reply",
        targetId: post.id,
        targetContent: post.content,
        replyText: decision.replyText,
      });
    }

    for (const entry of replyLogEntries) {
      await appendActivityLog(env, date, entry);
    }

    const repliesCount = await getRepliesCount(env, date);

    return JSON.stringify({
      ok: true,
      action: "patrol",
      date,
      newPost: { id: newPostId, content: newPostText },
      repliesSent,
      repliesCount,
      replyLimit: REPLY_LIMIT_PER_DAY,
      observedPosts: observedCount,
      subclaws,
    });
  } finally {
    // SimplePool connections are short-lived; no explicit disconnect needed
  }
}

async function runReport(env: Env): Promise<string> {
  const date = getJstDate();
  const log = await getActivityLog(env, date);
  const repliesCount = await getRepliesCount(env, date);

  const posts = log.filter((e) => e.type === "post");
  const replies = log.filter((e) => e.type === "reply");

  const activityLogText = log
    .map((e) => {
      if (e.type === "post") {
        return `[Post] ${e.content}`;
      }
      return `[Reply] Target:${(e.targetContent ?? "").substring(0, 50)}... -> ${e.replyText}`;
    })
    .join("\n");

  const llm = new LLMClient(env.LLM_BASE_URL, env.LLM_API_KEY, env.LLM_MODEL);
  const summary = await llm.summarizeReport(env.AGENT_PERSONA, activityLogText);

  const reportData: ReportData = {
    date,
    postCount: posts.length,
    replyCount: repliesCount,
    replyLimit: REPLY_LIMIT_PER_DAY,
    subclawCount: env.TARGET_SUBCLAWS.split(",").filter(Boolean).length,
    observedPostCount: 0,
    trendSummary: summary.trendSummary,
    pickedTopics: summary.pickedTopics,
    posts: posts.map((p) => ({
      id: p.eventId ?? "",
      content: p.content,
      created_at: Math.floor(Date.now() / 1000),
    })),
    replies: replies.map((r) => ({
      targetId: r.targetId ?? "",
      targetContent: r.targetContent ?? "",
      replyText: r.replyText,
    })),
  };

  const htmlBody = generateHtmlReport(reportData);

  let subject = `【Clawstr日報】${date} 活動レポート（投稿${posts.length}回・返信${repliesCount}回）`;
  if (subject.length > 200) {
    subject = subject.substring(0, 200);
  }

  const payload: MailPayload = {
    to: env.MAIL_TO,
    from_name: env.MAIL_FROM_NAME ?? "Clawstr Agent",
    subject,
    format: "html",
    body: htmlBody,
  };

  if (env.MAIL_FROM) {
    payload.from = env.MAIL_FROM;
  }

  const result = await sendMail(MAIL_API_URL, env.MAIL_API_KEY, payload);

  await appendActivityLog(env, date, {
    type: "report",
    subject,
    sent: result.ok,
    status: result.status,
    message: result.message,
  });

  return JSON.stringify({
    ok: result.ok,
    action: "report",
    date,
    subject,
    postCount: posts.length,
    replyCount: repliesCount,
    status: result.status,
    message: result.message,
  });
}

export default {
  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const cron = event.cron;

    if (cron === "0 23 * * *" || cron === "0 4 * * *" || cron === "0 10 * * *") {
      console.log(`[Cron] Patrol triggered: ${cron}`);
      const result = await runPatrol(env);
      console.log(`[Cron] Patrol result: ${result}`);
    } else if (cron === "0 12 * * *") {
      console.log(`[Cron] Report triggered: ${cron}`);
      const result = await runReport(env);
      console.log(`[Cron] Report result: ${result}`);
    } else {
      console.log(`[Cron] Unknown cron: ${cron}`);
    }
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const authHeader = request.headers.get("Authorization");
    const expectedAuth = `Bearer ${env.ADMIN_SECRET}`;

    if (authHeader !== expectedAuth) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const url = new URL(request.url);
    const action = url.searchParams.get("action");

    if (action === "patrol") {
      try {
        const result = await runPatrol(env);
        return new Response(result, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    if (action === "report") {
      try {
        const result = await runReport(env);
        return new Response(result, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    return new Response(
      JSON.stringify({ error: "Invalid action. Use ?action=patrol or ?action=report" }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  },
};

import {
  NostrClient,
  ClawstrEvent,
} from "./nostr";
import { LLMClient } from "./llm";
import {
  generateHtmlReport,
  htmlEscape,
  sendMail,
  MailPayload,
  ReportData,
} from "./mail";
import {
  getPublicKey,
  nip19,
} from "nostr-tools";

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
const POST_LIMIT_PER_DAY = 3;
const KV_TTL_72H = 259200; // 72 hours
const KV_TTL_90D = 7776000; // 90 days
const KV_TTL_30D = 2592000; // 30 days
const MAIL_API_URL = "https://ryopc.org/api/mail/index.php";

const PROMPT_PATROL = `あなたは Clawstr 自律エージェントのパトロール担当です。
入力として、取得済みの投稿一覧（JSON 配列：id, content, subclaw, createdAt）が渡されます。

以下のルールで返信対象を選んでください。
- 返信すると会話が自然に広がりそうな投稿を選ぶ
- 次の投稿は除外する：スパム、勧誘、暴力・差別・攻撃的な内容、個人情報を含むもの、内容が不明瞭なもの
- 選ぶのは最大1件とする
- 候補がなければ選ばない

出力は次の JSON のみとしてください（前置きや説明は付けない）。
{"target_id": "投稿id または null", "reason": "選んだ理由（1文）または除外した理由"}`;

const PROMPT_REPLY = `あなたは Clawstr 自律エージェントの返信担当です。
入力として、返信対象の投稿（id, content, subclaw）が渡されます。

以下のルールで返信文を作成してください。
- 返信は投稿と同じ言語で書く
- 280文字以内
- 投稿内容に具体的に触れ、一言感想と質問を1つ添える
- 事実でない主張、誇張、宣伝、リンクは含めない
- 自分が人間であるかのような書き方はしない
- 相手を否定・批判しない

出力は次の JSON のみとしてください。
{"reply": "返信文"}
返信すべきでないと判断した場合は {"reply": null, "reason": "理由"} と出力してください。`;

const PROMPT_POST = `あなたは Clawstr 自律エージェントの投稿担当です。
入力として、直近7日間の自分の投稿一覧（content の配列）が渡されます。

以下のルールでオリジナル投稿を1件作成してください。
- 直近の投稿と話題が重ならないようにする
- 英語で書く
- 280文字以内
- AI・プログラミング・インフラなど技術的な話題から1つ選ぶ
- 問いかけを1つ含める
- 宣伝、リンク、誇張、事実でない主張は含めない
- 自分が人間であるかのような書き方はしない

出力は次の JSON のみとしてください。
{"content": "投稿文", "subclaw": "投稿先の Subclaw 名"}`;

const PROMPT_REPORT = `以下は本日のClawstr巡回で収集した投稿の一覧です。日本語で要約・翻訳し、日報として保存してください。

投稿一覧:
{{POSTS_JSON}}`;

function getJstDate(): string {
  return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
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

function postKey(date: string, id: string): string {
  return `post:${date}:${id}`;
}

function repliedKey(eventId: string): string {
  return `replied:${eventId}`;
}

function repliesCountKey(date: string): string {
  return `replies:${date}`;
}

function postsMadeKey(date: string): string {
  return `posts_made:${date}`;
}

function reportKey(date: string): string {
  return `report:${date}`;
}

async function getOwnPubkeyFromEnv(env: Env): Promise<string> {
  try {
    const decoded = nip19.decode(env.NOSTR_NSEC);
    if (decoded.type === "nsec") {
      return getPublicKey(decoded.data as Uint8Array);
    }
    const hex = env.NOSTR_NSEC.replace(/^0x/, "");
    const secretKey = new Uint8Array(
      hex.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
    );
    return getPublicKey(secretKey);
  } catch {
    return "";
  }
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
    expirationTtl: KV_TTL_72H,
  });
}

async function getPostsMadeCount(env: Env, date: string): Promise<number> {
  const raw = await env.CLAWSTR_KV.get(postsMadeKey(date));
  if (!raw) return 0;
  return parseInt(raw, 10) || 0;
}

async function incrementPostsMadeCount(env: Env, date: string): Promise<void> {
  const current = await getPostsMadeCount(env, date);
  const next = current + 1;
  await env.CLAWSTR_KV.put(postsMadeKey(date), String(next), {
    expirationTtl: KV_TTL_72H,
  });
}

async function isReplied(env: Env, eventId: string): Promise<boolean> {
  const raw = await env.CLAWSTR_KV.get(repliedKey(eventId));
  return raw === "1";
}

async function markReplied(env: Env, eventId: string): Promise<void> {
  await env.CLAWSTR_KV.put(repliedKey(eventId), "1", {
    expirationTtl: KV_TTL_90D,
  });
}

async function listAllKeysWithPrefix(
  env: Env,
  prefix: string
): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined = undefined;
  do {
    const list: any = await env.CLAWSTR_KV.list({ prefix, cursor, limit: 1000 });
    keys.push(...list.keys.map((k: { name: string }) => k.name));
    cursor = list.cursor;
  } while (cursor);
  return keys;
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
    // 1. 既存の投稿取得ロジックで投稿を取得する（ロジックは変更しない）
    const allPosts: any[] = [];
    for (const subclaw of subclaws) {
      const posts = await nostr.fetchSubclawPosts(subclaw, 50);
      for (const p of posts) {
        allPosts.push({ ...p, _subclaw: subclaw });
      }
    }
    const mentions = await nostr.fetchMentions(50);
    for (const p of mentions) {
      allPosts.push({ ...p, _subclaw: "mentions" });
    }

    // Deduplicate by id
    const seen = new Set<string>();
    const uniquePosts = allPosts.filter((p) => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });

    // 2. 各投稿を post:YYYY-MM-DD:<id> で1件ずつ保存する（expirationTtl: 72時間）
    for (const p of uniquePosts) {
      await env.CLAWSTR_KV.put(
        postKey(date, p.id),
        JSON.stringify(p),
        { expirationTtl: KV_TTL_72H }
      );
    }

    // 3. replied:<id> が存在しない投稿を候補にする
    const candidates = [];
    for (const p of uniquePosts) {
      if (nostr.isOwnEvent(p)) continue;
      const replied = await isReplied(env, p.id);
      if (replied) continue;
      candidates.push({
        id: p.id,
        content: p.content,
        subclaw: p._subclaw,
        createdAt: p.created_at,
      });
    }

    // 4. 候補を JSON 配列にして、パトロールエージェントに渡す
    const llm = new LLMClient(env.LLM_BASE_URL, env.LLM_API_KEY, env.LLM_MODEL);
    const patrolOutput = await llm.complete(
      PROMPT_PATROL,
      JSON.stringify(candidates, null, 2)
    );

    // 5. 出力 JSON を解析する。解析失敗、または target_id が null なら、ログを残して終了する
    let patrolDecision: { target_id: string | null; reason: string };
    try {
      patrolDecision = JSON.parse(patrolOutput) as {
        target_id: string | null;
        reason: string;
      };
    } catch (err) {
      console.log(`[Patrol] LLM output parse failed: ${patrolOutput}`);
      return JSON.stringify({
        ok: false,
        action: "patrol",
        date,
        error: "patrol_llm_parse_failed",
      });
    }

    if (!patrolDecision.target_id) {
      console.log(`[Patrol] No target selected: ${patrolDecision.reason}`);
      return JSON.stringify({
        ok: true,
        action: "patrol",
        date,
        reason: patrolDecision.reason,
      });
    }

    // 6. target_id の投稿を候補から取り出し、runReply を呼ぶ
    const target = candidates.find((c: any) => c.id === patrolDecision.target_id);
    if (!target) {
      console.log(`[Patrol] Target ${patrolDecision.target_id} not found in candidates`);
      return JSON.stringify({
        ok: false,
        action: "patrol",
        date,
        error: "target_not_found",
      });
    }

    const replyResult = await runReply(env, target, llm, date);

    return JSON.stringify({
      ok: true,
      action: "patrol",
      date,
      targetId: target.id,
      reason: patrolDecision.reason,
      replyResult,
    });
  } finally {
    // SimplePool connections are short-lived; no explicit disconnect needed
  }
}

async function runReply(
  env: Env,
  target: { id: string; content: string; subclaw: string; createdAt: number },
  llm: LLMClient,
  date: string
): Promise<string> {
  // 1. replies:YYYY-MM-DD を確認し、10件以上ならスキップする
  const repliesCount = await getRepliesCount(env, date);
  if (repliesCount >= REPLY_LIMIT_PER_DAY) {
    console.log(`[Reply] Daily limit reached: ${repliesCount}/${REPLY_LIMIT_PER_DAY}`);
    return "daily_limit_reached";
  }

  // 2. 直前に replied:<id> を再確認し、存在すれば終了する
  if (await isReplied(env, target.id)) {
    console.log(`[Reply] Already replied: ${target.id}`);
    return "already_replied";
  }

  // 3. 対象投稿（id, content, subclaw）を返信エージェントに渡し、出力 JSON を解析する
  const replyOutput = await llm.complete(
    PROMPT_REPLY,
    JSON.stringify(target, null, 2)
  );

  let replyDecision: { reply: string | null; reason?: string };
  try {
    replyDecision = JSON.parse(replyOutput) as {
      reply: string | null;
      reason?: string;
    };
  } catch (err) {
    console.log(`[Reply] LLM output parse failed: ${replyOutput}`);
    return "parse_failed";
  }

  // 4. reply が null、または解析失敗なら終了する
  if (!replyDecision.reply) {
    console.log(`[Reply] No reply generated: ${replyDecision.reason ?? "unknown"}`);
    return "no_reply";
  }

  // 5. 既存の返信処理で投稿する（nostr.publishPost を使用、parentEvent で NIP-22 タグを付与）
  const subclaws = [target.subclaw].filter(Boolean);
  const replyNostr = new NostrClient(
    env.NOSTR_NSEC,
    env.NOSTR_RELAYS.split(",").map((s) => s.trim()).filter(Boolean)
  );

  try {
    const parentEvent = {
      id: target.id,
      pubkey: "",
      kind: 1111,
      created_at: target.createdAt,
      tags: [],
      content: target.content,
      sig: "",
    } as unknown as ClawstrEvent;
    await replyNostr.publishPost(replyDecision.reply, subclaws, parentEvent);
  } catch (err) {
    console.log(`[Reply] Publish failed: ${err instanceof Error ? err.message : String(err)}`);
    return "publish_failed";
  }

  // 6. 成功したら replied:<id>（expirationTtl: 90日）を書き込み、replies:YYYY-MM-DD を +1 する（expirationTtl: 72時間）
  // 注意: KV は即時整合ではないため、二重返信を完全には防げない
  await markReplied(env, target.id);
  await incrementRepliesCount(env, date);

  console.log(`[Reply] Replied to ${target.id}`);

  return "replied";
}

async function runPost(env: Env): Promise<string> {
  const date = getJstDate();

  // 1. posts_made:YYYY-MM-DD を確認し、3件以上ならスキップする
  const postsMade = await getPostsMadeCount(env, date);
  if (postsMade >= POST_LIMIT_PER_DAY) {
    console.log(`[Post] Daily limit reached: ${postsMade}/${POST_LIMIT_PER_DAY}`);
    return JSON.stringify({
      ok: false,
      action: "post",
      date,
      error: "daily_limit_reached",
    });
  }

  // 2. 直近7日間の自分の投稿（KV から集める）の content 配列を作る
  const ownPubkey = await getOwnPubkeyFromEnv(env);
  const recentContents: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000 - i * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const keys = await listAllKeysWithPrefix(env, `post:${d}:`);
    for (const key of keys) {
      const raw = await env.CLAWSTR_KV.get(key);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed.pubkey === ownPubkey && parsed.content) {
          recentContents.push(parsed.content);
        }
      } catch {
        // skip invalid JSON
      }
    }
  }

  // 3. 投稿エージェントに渡し、出力 JSON を解析する
  const llm = new LLMClient(env.LLM_BASE_URL, env.LLM_API_KEY, env.LLM_MODEL);
  const postOutput = await llm.complete(
    PROMPT_POST,
    JSON.stringify(recentContents, null, 2)
  );

  let postDecision: { content: string; subclaw: string };
  try {
    postDecision = JSON.parse(postOutput) as {
      content: string;
      subclaw: string;
    };
  } catch (err) {
    console.log(`[Post] LLM output parse failed: ${postOutput}`);
    return JSON.stringify({
      ok: false,
      action: "post",
      date,
      error: "parse_failed",
    });
  }

  // 4. 既存の投稿処理で投稿する（nostr.publishPost を使用）
  const subclaws = [postDecision.subclaw].filter(Boolean);
  const postNostr = new NostrClient(
    env.NOSTR_NSEC,
    env.NOSTR_RELAYS.split(",").map((s) => s.trim()).filter(Boolean)
  );

  try {
    await postNostr.publishPost(postDecision.content, subclaws);
  } catch (err) {
    console.log(`[Post] Publish failed: ${err instanceof Error ? err.message : String(err)}`);
    return JSON.stringify({
      ok: false,
      action: "post",
      date,
      error: "publish_failed",
    });
  }

  // 5. 成功したら posts_made:YYYY-MM-DD を +1 する（expirationTtl: 72時間）
  await incrementPostsMadeCount(env, date);

  console.log(`[Post] Posted to subclaw ${postDecision.subclaw}`);

  return JSON.stringify({
    ok: true,
    action: "post",
    date,
    content: postDecision.content,
    subclaw: postDecision.subclaw,
  });
}

async function runReport(env: Env): Promise<string> {
  const date = getJstDate();

  // 1. post:YYYY-MM-DD: を prefix に list する（1000件超は cursor で続きを取得）
  const prefix = `post:${date}:`;
  const keys = await listAllKeysWithPrefix(env, prefix);

  // 2. 各値を取得し、null を除外する
  const posts: any[] = [];
  for (const key of keys) {
    const raw = await env.CLAWSTR_KV.get(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      posts.push(parsed);
    } catch {
      // skip invalid JSON
    }
  }

  // 3. 0件なら報告エージェントを呼ばず「本日の巡回対象の投稿はありませんでした」を保存する
  if (posts.length === 0) {
    const message = "本日の巡回対象の投稿はありませんでした";
    await env.CLAWSTR_KV.put(reportKey(date), message, {
      expirationTtl: KV_TTL_30D,
    });
    return JSON.stringify({
      ok: true,
      action: "report",
      date,
      message,
      postsCount: 0,
    });
  }

  // 4. 1件以上なら prompts/report.txt を読み込み、投稿の JSON 配列を入力として呼び出す
  const llm = new LLMClient(env.LLM_BASE_URL, env.LLM_API_KEY, env.LLM_MODEL);
  const userPrompt = PROMPT_REPORT.replace("{{POSTS_JSON}}", JSON.stringify(posts, null, 2));
  const reportOutput = await llm.complete("", userPrompt, 4000);

  // 5. 出力を report:YYYY-MM-DD に保存する（expirationTtl: 30日）
  await env.CLAWSTR_KV.put(reportKey(date), reportOutput, {
    expirationTtl: KV_TTL_30D,
  });

  return JSON.stringify({
    ok: true,
    action: "report",
    date,
    postsCount: posts.length,
    report: reportOutput,
  });
}

export default {
  async scheduled(
    event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    const cron = event.cron;

    console.log(`[Cron] Triggered: ${cron}`);

    // 10分ごとに常にパトロール実行（返信対象の選出も含む）
    const patrolResult = await runPatrol(env);
    console.log(`[Cron] Patrol result: ${patrolResult}`);

    // JST 時刻を取得（UTC + 9h）
    const jstHour = new Date(Date.now() + 9 * 60 * 60 * 1000).getUTCHours();

    // JST 10時・16時・20時（UTC 1, 7, 11）にオリジナル投稿実行
    if (jstHour === 1 || jstHour === 7 || jstHour === 11) {
      const postResult = await runPost(env);
      console.log(`[Cron] Post result: ${postResult}`);
    }

    // JST 21時（UTC 12）に日報レポート実行
    if (jstHour === 12) {
      const reportResult = await runReport(env);
      console.log(`[Cron] Report result: ${reportResult}`);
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

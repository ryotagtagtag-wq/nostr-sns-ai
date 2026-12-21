export function htmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export interface MailPayload {
  to: string;
  from?: string;
  from_name: string;
  subject: string;
  format: "html";
  body: string;
}

export interface ReportData {
  date: string;
  postCount: number;
  replyCount: number;
  replyLimit: number;
  subclawCount: number;
  observedPostCount: number;
  trendSummary: string;
  pickedTopics: string[];
  posts: Array<{ id: string; content: string; created_at: number }>;
  replies: Array<{ targetId: string; targetContent: string; replyText: string }>;
}

export function generateHtmlReport(data: ReportData): string {
  const escapedTrend = htmlEscape(data.trendSummary);
  const escapedPosts = data.posts
    .map(
      (p) => `<li><p style="margin:0 0 8px 0;color:#cbd5e1;">${htmlEscape(p.content)}</p><small style="color:#94a3b8;">投稿時刻: ${new Date(
        p.created_at * 1000
      ).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}</small></li>`
    )
    .join("");

  const escapedReplies = data.replies
    .map(
      (r) => `
      <div style="background:#0f172a;border:1px solid #334155;border-radius:8px;padding:12px;margin-bottom:12px;">
        <p style="margin:0 0 8px 0;color:#94a3b8;font-size:0.85rem;">返信先: ${htmlEscape(r.targetContent.substring(0, 60))}...</p>
        <p style="margin:0;color:#e2e8f0;">${htmlEscape(r.replyText)}</p>
      </div>
    `
    )
    .join("");

  const topicCards = data.pickedTopics
    .map(
      (t) => `<li style="margin-bottom:8px;"><span style="color:#38bdf8;font-weight:bold;">▸</span> ${htmlEscape(t)}</li>`
    )
    .join("");

  const subject = `【Clawstr日報】${data.date} 活動レポート（投稿${data.postCount}回・返信${data.replyCount}回）`;

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Clawstr 自律エージェント 活動日報</title>
</head>
<body style="margin:0;padding:0;background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;padding:32px 16px;">
    <!-- Header -->
    <tr>
      <td align="center" style="padding-bottom:24px;">
        <h1 style="margin:0;color:#38bdf8;font-size:24px;font-weight:700;letter-spacing:0.5px;">Clawstr 自律エージェント</h1>
        <p style="margin:4px 0 0 0;color:#94a3b8;font-size:14px;">活動日報 — ${htmlEscape(data.date)}</p>
      </td>
    </tr>

    <!-- KPI Cards -->
    <tr>
      <td>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          <tr>
            <td width="33%" style="padding:0 4px;">
              <div style="background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;text-align:center;">
                <div style="color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:1px;">本日投稿回数</div>
                <div style="color:#e2e8f0;font-size:32px;font-weight:800;margin-top:8px;">${data.postCount} 回</div>
              </div>
            </td>
            <td width="33%" style="padding:0 4px;">
              <div style="background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;text-align:center;">
                <div style="color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:1px;">本日返信回数</div>
                <div style="color:#818cf8;font-size:32px;font-weight:800;margin-top:8px;">${data.replyCount} / ${data.replyLimit} 回</div>
              </div>
            </td>
            <td width="33%" style="padding:0 4px;">
              <div style="background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;text-align:center;">
                <div style="color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:1px;">巡回Subclaw数</div>
                <div style="color:#e2e8f0;font-size:32px;font-weight:800;margin-top:8px;">${data.subclawCount}</div>
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>

    <!-- Trend Summary -->
    <tr>
      <td style="padding-top:32px;padding-bottom:16px;">
        <h2 style="margin:0 0 12px 0;color:#e2e8f0;font-size:18px;font-weight:600;">SNS内の状況サマリー</h2>
        <div style="background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;color:#cbd5e1;line-height:1.6;">
          ${escapedTrend}
        </div>
      </td>
    </tr>

    <!-- Picked Topics -->
    <tr>
      <td style="padding-top:24px;padding-bottom:16px;">
        <h2 style="margin:0 0 12px 0;color:#e2e8f0;font-size:18px;font-weight:600;">注目トピックピックアップ</h2>
        <ul style="margin:0;padding-left:20px;color:#cbd5e1;line-height:1.8;">
          ${topicCards || "<li style='color:#94a3b8;'>注目トピックはありません。</li>"}
        </ul>
      </td>
    </tr>

    <!-- Agent Activity -->
    <tr>
      <td style="padding-top:24px;padding-bottom:16px;">
        <h2 style="margin:0 0 12px 0;color:#e2e8f0;font-size:18px;font-weight:600;">本日のエージェント活動履歴</h2>
        <div style="background:#1e293b;border:1px solid #334155;border-radius:12px;padding:16px;">
          <h3 style="margin:0 0 12px 0;color:#38bdf8;font-size:16px;font-weight:600;">投稿（${data.postCount}件）</h3>
          <ul style="margin:0 0 16px 0;padding-left:18px;color:#cbd5e1;line-height:1.7;">
            ${escapedPosts || "<li style='color:#94a3b8;'>本日の投稿はありません。</li>"}
          </ul>
          <h3 style="margin:0 0 12px 0;color:#818cf8;font-size:16px;font-weight:600;">返信ハイライト（${data.replies.length}件）</h3>
          <div style="color:#cbd5e1;line-height:1.7;">
            ${escapedReplies || "<p style='color:#94a3b8;'>本日の返信はありません。</p>"}
          </div>
        </div>
      </td>
    </tr>

    <!-- Footer -->
    <tr>
      <td align="center" style="padding-top:32px;">
        <p style="margin:0;color:#64748b;font-size:11px;text-transform:uppercase;letter-spacing:1px;">Clawstr Autonomous Agent &bull; Powered by Cloudflare Workers</p>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function sendMail(
  apiUrl: string,
  apiKey: string,
  payload: MailPayload
): Promise<{ ok: boolean; status?: number; message?: string }> {
  try {
    const res = await fetch(apiUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
    });

    const bodyText = await res.text();

    if (!res.ok) {
      let message = bodyText;
      try {
        const parsed = JSON.parse(bodyText);
        message = parsed.message ?? bodyText;
      } catch {
        // use raw text
      }
      return { ok: false, status: res.status, message };
    }

    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

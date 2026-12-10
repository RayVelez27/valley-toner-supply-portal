/**
 * Transactional email through Resend. Without an API key, emails are logged instead
 * (handy for local development: the sign-in link shows up in the terminal).
 */

import { settings } from "./config";
import { escapeHtml as h, usd } from "./format";
import type { Order } from "./orders";

export async function send(
  to: Array<string | null | undefined> | string,
  subject: string,
  html: string,
  text: string,
  replyTo?: string | null,
): Promise<void> {
  const recipients = [...new Set((Array.isArray(to) ? to : [to]).filter((t): t is string => Boolean(t)))];
  if (recipients.length === 0) return;
  if (!settings.resendApiKey) {
    console.warn(`RESEND_API_KEY not set. Email to ${recipients.join(", ")}\nSubject: ${subject}\n\n${text}\n`);
    return;
  }
  const body: Record<string, unknown> = { from: settings.mailFrom, to: recipients, subject, html, text };
  if (replyTo) body.reply_to = replyTo;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.resendApiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`Resend error ${r.status}: ${(await r.text()).slice(0, 300)}`);
}

// ------------------------------------------------------------------ templates

function layout(content: string): string {
  const base = settings.baseUrl;
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f5f6f8;font-family:Manrope,Arial,sans-serif;color:#1b1d24">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;padding:24px 12px">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e3e5ea;border-radius:8px;overflow:hidden">
    <tr><td style="background:#1b1d24;padding:20px 28px">
      <img src="${h(base)}/static/logo-white.png" alt="Valley Toner Supply" width="165" style="display:block;width:165px;height:auto;border:0">
    </td></tr>
    <tr><td style="height:3px;line-height:3px;font-size:0;background:linear-gradient(90deg,#f4dc4a 0 33.3%,#2bb5e0 33.3% 66.6%,#e0218a 66.6%);background-color:#2bb5e0">&nbsp;</td></tr>
    <tr><td style="padding:32px 28px">${content}</td></tr>
    <tr><td style="padding:18px 28px;border-top:1px solid #e3e5ea;color:#5a6070;font-size:12px">
      Valley Toner Supply &middot; Remanufactured toner &amp; ink for Central Valley businesses
    </td></tr>
  </table>
</td></tr>
</table>
</body></html>`;
}

const button = (href: string, label: string) =>
  `<a href="${h(href)}" style="display:inline-block;padding:12px 20px;background:#1b1d24;color:#ffffff;border-radius:6px;font-weight:800;font-size:14px;text-decoration:none">${h(label)}</a>`;

function linesTable(order: Order): string {
  const rows = order.lines
    .map(
      (l) => `<tr>
    <td style="padding:10px 0;border-bottom:1px solid #e3e5ea">${h(l.name)}<br><span style="color:#5a6070;font-size:12px">${h(l.sku)} &middot; ${l.qty} &times; ${usd(l.unit_price)}</span></td>
    <td align="right" style="padding:10px 0;border-bottom:1px solid #e3e5ea;white-space:nowrap">${usd(l.line_total)}</td>
  </tr>`,
    )
    .join("\n");
  const extra = [
    Number(order.shipping) > 0 ? `<tr><td style="padding:2px 0;color:#5a6070">Shipping</td><td align="right">${usd(order.shipping)}</td></tr>` : "",
    Number(order.tax) > 0 ? `<tr><td style="padding:2px 0;color:#5a6070">Sales tax</td><td align="right">${usd(order.tax)}</td></tr>` : "",
  ].join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse">
  ${rows}
  <tr><td style="padding:10px 0 2px;color:#5a6070">Subtotal</td><td align="right" style="padding:10px 0 2px">${usd(order.subtotal)}</td></tr>
  ${extra}
  <tr><td style="padding:8px 0;font-weight:800;font-size:16px">Total paid</td><td align="right" style="padding:8px 0;font-weight:800;font-size:16px">${usd(order.total)}</td></tr>
</table>`;
}

// ------------------------------------------------------------------ messages

export async function sendLoginLink(to: string, name: string, link: string): Promise<void> {
  const html = layout(`<h1 style="margin:0 0 12px;font-family:Sora,Arial,sans-serif;font-size:24px">Sign in to your portal</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#4a5060">Hi ${h(name || "there")}, use the button below to sign in to the Valley Toner Supply business portal.</p>
<a href="${h(link)}" style="display:inline-block;padding:14px 24px;background:#1b1d24;color:#ffffff;border-radius:6px;font-weight:800;font-size:14px;text-decoration:none">Sign in</a>
<p style="margin:24px 0 0;font-size:13px;line-height:1.6;color:#5a6070">This link expires in 15 minutes and works once. If you didn't request it, you can ignore this email.</p>`);
  await send(
    to,
    "Your Valley Toner Supply sign-in link",
    html,
    `Hi ${name || "there"},\n\nSign in to the Valley Toner Supply portal:\n${link}\n\n` +
      "This link expires in 15 minutes and can be used once. If you didn't ask for it, ignore this email.",
  );
}

/** Confirmation to the customer, notification to Valley Toner. */
export async function sendOrderEmails(order: Order): Promise<void> {
  const base = settings.baseUrl;
  const linesTxt = order.lines.map((l) => `  ${l.qty} x ${l.name} (${l.sku}) @ $${l.unit_price}`).join("\n");

  const confirmation = layout(`<h1 style="margin:0 0 8px;font-family:Sora,Arial,sans-serif;font-size:24px">Thanks for your order</h1>
<p style="margin:0 0 24px;font-size:15px;line-height:1.6;color:#4a5060">Order <strong>${h(order.number)}</strong> for ${h(order.company_name)} is confirmed and paid. We'll let you know if we have any questions.</p>
${linesTable(order)}
${order.po_number ? `<p style="margin:16px 0 0;font-size:14px">PO number: <strong>${h(order.po_number)}</strong></p>` : ""}
<p style="margin:24px 0 0">${button(`${base}/orders/${order.id}`, "View your order")}</p>
<p style="margin:20px 0 0;font-size:13px;color:#5a6070">Questions? Just reply to this email.</p>`);
  await send(
    [order.user_email, order.billing_email],
    `Order ${order.number} confirmed - Valley Toner Supply`,
    confirmation,
    `Thanks for your order ${order.number}.\n\n${linesTxt}\n\nTotal: $${order.total}\n\nView it at ${base}/orders/${order.id}`,
  );

  const a = order.ship_to ?? {};
  const shipTo = [a.line1, a.line2, a.city, a.state, a.postal_code].filter(Boolean).join(" ");
  const notification = layout(`<h1 style="margin:0 0 8px;font-family:Sora,Arial,sans-serif;font-size:22px">New portal order ${h(order.number)}</h1>
<p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#4a5060"><strong>${h(order.company_name)}</strong> paid ${usd(order.total)} by card${order.user_name ? ` (${h(order.user_name)}, ${h(order.user_email)})` : ""}.</p>
${linesTable(order)}
<p style="margin:16px 0 0;font-size:14px;line-height:1.7">
  PO: <strong>${h(order.po_number || "-")}</strong><br>
  Delivery notes: ${h(order.notes || "-")}<br>
  Ship to: ${h(shipTo)}
</p>
<p style="margin:24px 0 0">${button(`${base}/admin/orders/${order.id}`, "Open in admin")}</p>`);
  await send(
    settings.orderNotifyTo,
    `New portal order ${order.number}: ${order.company_name} ($${order.total})`,
    notification,
    `New portal order ${order.number} from ${order.company_name}.\n\n${linesTxt}\n\nTotal: $${order.total}\n` +
      `PO: ${order.po_number || "-"}\nNotes: ${order.notes || "-"}\n\n${base}/admin/orders/${order.id}`,
    order.user_email,
  );
}

export async function sendAdminAlert(subject: string, message: string): Promise<void> {
  const html = layout(`<h1 style="margin:0 0 12px;font-family:Sora,Arial,sans-serif;font-size:22px;color:#c0262d">${h(subject)}</h1>
<p style="margin:0;font-size:15px;line-height:1.6;color:#4a5060;white-space:pre-wrap">${h(message)}</p>`);
  await send(settings.orderNotifyTo, `[Portal] ${subject}`, html, message);
}

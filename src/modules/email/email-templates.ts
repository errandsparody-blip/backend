/**
 * Email templates — pure functions returning { subject, html, text }.
 *
 * Implementation Plan §6.8.
 *
 * The HTML uses table-based layout (the only layout primitive that survives
 * every email client) and inlined styles in LEDGR colours:
 *
 *   cream   #F1EFE9   page background
 *   ink     #0A0A0A   primary text
 *   amber   #C99428   single-CTA accent
 *
 * Every template MUST include a plain-text twin so screen readers and
 * spam-filters get a clean copy. Every URL goes through encodeURIComponent
 * for query params; no raw user input lands in HTML attributes.
 */

import { loadConfig } from "../../common/config";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const cfg = loadConfig();

// ---------------------------------------------------------------------------
// Shared HTML chrome — header, container, footer, single-button CTA.
// ---------------------------------------------------------------------------

function escape(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function shell(args: { eyebrow: string; title: string; bodyHtml: string; cta?: { label: string; href: string } }): string {
  const cta = args.cta
    ? `
      <tr>
        <td style="padding:24px 32px 8px 32px;">
          <a href="${escape(args.cta.href)}"
             style="display:inline-block;padding:12px 24px;background:#C99428;color:#0A0A0A;text-decoration:none;font-family:'Inter Tight',Helvetica,Arial,sans-serif;font-weight:600;font-size:13px;letter-spacing:1.5px;text-transform:uppercase;border-radius:4px;">
            ${escape(args.cta.label)}
          </a>
        </td>
      </tr>`
    : "";

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escape(args.title)}</title></head>
<body style="margin:0;padding:0;background:#F1EFE9;font-family:'Inter Tight',Helvetica,Arial,sans-serif;color:#0A0A0A;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#F1EFE9;">
    <tr>
      <td align="center" style="padding:32px 16px;">
        <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="background:#FFFFFF;border:1px solid #E2DFD7;">
          <tr>
            <td style="padding:24px 32px;border-bottom:1px solid #E2DFD7;">
              <div style="font-family:Helvetica,Arial,sans-serif;font-size:11px;letter-spacing:1.6px;text-transform:uppercase;color:#777270;">USA ERRANDS</div>
            </td>
          </tr>
          <tr>
            <td style="padding:32px 32px 0 32px;">
              <div style="font-family:'JetBrains Mono',monospace;font-size:11px;letter-spacing:1.6px;text-transform:uppercase;color:#777270;margin-bottom:8px;">${escape(args.eyebrow)}</div>
              <h1 style="margin:0 0 16px 0;font-size:24px;font-weight:600;line-height:1.3;color:#0A0A0A;">${escape(args.title)}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:0 32px 16px 32px;font-size:15px;line-height:1.6;color:#3A3A3A;">
              ${args.bodyHtml}
            </td>
          </tr>
          ${cta}
          <tr>
            <td style="padding:24px 32px;border-top:1px solid #E2DFD7;font-family:Helvetica,Arial,sans-serif;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#9C9892;">
              
              Reply to <a href="mailto:${escape(cfg.EMAIL_REPLY_TO)}" style="color:#9C9892;text-decoration:underline;">${escape(cfg.EMAIL_REPLY_TO)}</a> for help.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export function emailVerifyTemplate(args: { email: string; code: string }): RenderedEmail {
  // Render the 6-digit code as a large, monospaced, easy-to-copy block. We
  // render it as plain text inside a styled div so it survives every email
  // client — Gmail, Outlook, native iOS Mail. No clickable link to mangle.
  const codeBlock = `
    <div style="margin:8px 0 16px 0;padding:20px 24px;background:#F1EFE9;border:1px solid #E2DFD7;border-radius:6px;text-align:center;">
      <div style="font-family:'JetBrains Mono',Menlo,Consolas,monospace;font-size:32px;font-weight:600;letter-spacing:8px;color:#0A0A0A;">${escape(args.code)}</div>
    </div>`;

  return {
    subject: `${args.code} is your USA Errands verification code`,
    html: shell({
      eyebrow: "  Verify your email",
      title: "Your verification code",
      bodyHtml: `<p style="margin:0 0 12px 0;">Enter this code on the verification screen to confirm <strong>${escape(args.email)}</strong>.</p>
        ${codeBlock}
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">The code expires in 15 minutes and only works once.</p>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">If you didn't sign up, ignore this email — your address won't be added.</p>`,
    }),
    text:
      `Your USA Errands verification code\n\n` +
      `Enter this code on the verification screen to confirm ${args.email}:\n\n` +
      `    ${args.code}\n\n` +
      `The code expires in 15 minutes and only works once.\n\n` +
      `If you didn't sign up, ignore this email.`,
  };
}

export function passwordResetTemplate(args: { email: string; resetUrl: string }): RenderedEmail {
  return {
    subject: "Reset your USA Errands password",
    html: shell({
      eyebrow: "  Password reset",
      title: "Reset your password",
      bodyHtml: `<p style="margin:0 0 12px 0;">We received a password reset request for <strong>${escape(args.email)}</strong>.</p>
        <p style="margin:0 0 12px 0;">The link expires in 60 minutes and only works once. If you didn't request a reset, ignore this email; your password won't change.</p>`,
      cta: { label: "Reset password", href: args.resetUrl },
    }),
    text:
      `Reset your USA Errands password\n\n` +
      `We received a password reset request for ${args.email}. Open this link within 60 minutes:\n${args.resetUrl}\n\n` +
      `If you didn't request a reset, ignore this email.`,
  };
}

/**
 * Sent when someone tries to sign up with an email that already has an
 * account. The signup endpoint returns a generic success in that case — we
 * never confirm/deny existence to the caller — but the legitimate owner of
 * the inbox needs a useful next step. This email gives them one.
 */
export function existingAccountReminderTemplate(args: { email: string }): RenderedEmail {
  return {
    subject: "You already have a USA Errands account",
    html: shell({
      eyebrow: "  Account exists",
      title: "Looks like you've been here before",
      bodyHtml: `<p style="margin:0 0 12px 0;">Someone — probably you — just tried to sign up using <strong>${escape(args.email)}</strong>. There's already an account with this email.</p>
        <p style="margin:0 0 12px 0;">Sign in below to pick up where you left off, or reset your password if you've forgotten it.</p>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">If this wasn't you, no action is needed — your account hasn't changed.</p>`,
      cta: { label: "Sign in", href: `${cfg.WEB_PUBLIC_URL}/login` },
    }),
    text:
      `You already have a USA Errands account\n\n` +
      `Someone tried to sign up using ${args.email}. There's already an account with this email.\n` +
      `Sign in here: ${cfg.WEB_PUBLIC_URL}/login\n` +
      `Forgot your password? Reset it: ${cfg.WEB_PUBLIC_URL}/forgot-password\n\n` +
      `If this wasn't you, no action is needed.`,
  };
}

export function mfaEnrolledTemplate(args: { email: string }): RenderedEmail {
  return {
    subject: "Two-factor authentication is on",
    html: shell({
      eyebrow: "  MFA enrolled",
      title: "Your account is protected by 2FA",
      bodyHtml: `<p style="margin:0 0 12px 0;">Two-factor authentication has been turned on for <strong>${escape(args.email)}</strong>.</p>
        <p style="margin:0 0 12px 0;">If you didn't do this, sign in now and remove the device, then change your password.</p>`,
      cta: { label: "Open account settings", href: `${cfg.WEB_PUBLIC_URL}/settings/security` },
    }),
    text:
      `Two-factor authentication is on\n\n` +
      `2FA was just enabled for ${args.email}. If you didn't do this, sign in now ` +
      `and remove the device, then change your password.\n${cfg.WEB_PUBLIC_URL}/settings/security`,
  };
}

// ---------------------------------------------------------------------------
// Vendor lifecycle
// ---------------------------------------------------------------------------

export function kycApprovedTemplate(args: { businessName: string }): RenderedEmail {
  return {
    subject: "KYC approved — you're good to ship",
    html: shell({
      eyebrow: "  KYC approved",
      title: `${args.businessName} is verified`,
      bodyHtml: `<p style="margin:0 0 12px 0;">Your KYC review is complete. Once you accept the vendor agreement, your account becomes active and you can submit your first PSN.</p>`,
      cta: { label: "Go to dashboard", href: `${cfg.WEB_PUBLIC_URL}/` },
    }),
    text:
      `KYC approved — you're good to ship\n\n` +
      `Your KYC review is complete. Accept the vendor agreement and you can submit your first PSN.\n` +
      `${cfg.WEB_PUBLIC_URL}/`,
  };
}

export function kycResubmissionTemplate(args: {
  businessName: string;
  reason: string;
}): RenderedEmail {
  return {
    subject: "Action needed: KYC resubmission requested",
    html: shell({
      eyebrow: "  KYC resubmission",
      title: `Quick fixes needed for ${args.businessName}`,
      bodyHtml: `<p style="margin:0 0 12px 0;">Our review team needs a few details corrected before we can finish verifying your account.</p>
        <div style="margin:8px 0 16px 0;padding:14px 18px;background:#F1EFE9;border-left:3px solid #C99428;color:#0A0A0A;font-size:14px;line-height:1.55;">
          ${escape(args.reason)}
        </div>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">Update your settings, then we'll re-review automatically — no need to email us back.</p>`,
      cta: { label: "Update settings", href: `${cfg.WEB_PUBLIC_URL}/settings` },
    }),
    text:
      `Action needed: KYC resubmission requested\n\n` +
      `${args.businessName} — our review team needs a few details corrected before we can finish verifying your account:\n\n` +
      `${args.reason}\n\n` +
      `Update your settings here: ${cfg.WEB_PUBLIC_URL}/settings\n` +
      `We'll re-review once you've made the changes.`,
  };
}

export function kycRejectedTemplate(args: {
  businessName: string;
  reason: string;
}): RenderedEmail {
  return {
    subject: "KYC review outcome",
    html: shell({
      eyebrow: "  KYC declined",
      title: "We weren't able to verify your account",
      bodyHtml: `<p style="margin:0 0 12px 0;">Hi ${escape(args.businessName)} — we've finished reviewing the information you provided and can't proceed with onboarding right now.</p>
        <div style="margin:8px 0 16px 0;padding:14px 18px;background:#F1EFE9;border-left:3px solid #C0392B;color:#0A0A0A;font-size:14px;line-height:1.55;">
          ${escape(args.reason)}
        </div>
        <p style="margin:0 0 12px 0;">If you believe this was a mistake or you have additional documentation that addresses the concern, reply to this email and we'll take another look.</p>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">No further action is needed; your account is now closed and no charges have been made.</p>`,
    }),
    text:
      `KYC review outcome\n\n` +
      `Hi ${args.businessName} — we've finished reviewing the information you provided and can't proceed with onboarding right now.\n\n` +
      `${args.reason}\n\n` +
      `If you believe this was a mistake or have additional documentation that addresses the concern, reply to this email and we'll take another look.\n\n` +
      `No further action is needed; your account is now closed and no charges have been made.`,
  };
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

export function lowBalanceTemplate(args: { businessName: string; balanceCents: number; thresholdCents: number }): RenderedEmail {
  const balance = `$${(args.balanceCents / 100).toFixed(2)}`;
  const threshold = `$${(args.thresholdCents / 100).toFixed(2)}`;
  return {
    subject: `Wallet balance low — ${balance}`,
    html: shell({
      eyebrow: "  Wallet alert",
      title: "Your wallet balance is low",
      bodyHtml: `<p style="margin:0 0 12px 0;">${escape(args.businessName)}'s balance is <strong>${balance}</strong>, at or below your alert threshold of ${threshold}.</p>
        <p style="margin:0 0 12px 0;">Add funds to keep fulfillments running. New orders will fail with insufficient funds at $0.</p>`,
      cta: { label: "Add funds", href: `${cfg.WEB_PUBLIC_URL}/wallet/fund` },
    }),
    text:
      `Wallet balance low — ${balance}\n\n` +
      `${args.businessName}'s balance is ${balance}, at or below your alert threshold of ${threshold}.\n\n` +
      `Add funds: ${cfg.WEB_PUBLIC_URL}/wallet/fund`,
  };
}

/**
 * Low / out-of-stock alert (client Dec task #3). Lists the vendor's products
 * that have hit the low-stock threshold (or zero), so they can restock before
 * orders start holding. One digest per dip; re-sent after a restock + new dip.
 */
export function lowStockTemplate(args: {
  businessName: string;
  items: Array<{ name: string; available: number; country?: string | null; out: boolean }>;
}): RenderedEmail {
  const outCount = args.items.filter((i) => i.out).length;
  const lowCount = args.items.length - outCount;
  const headline =
    outCount > 0 && lowCount > 0
      ? `${outCount} out of stock, ${lowCount} running low`
      : outCount > 0
        ? `${outCount} product${outCount === 1 ? "" : "s"} out of stock`
        : `${lowCount} product${lowCount === 1 ? "" : "s"} running low`;
  const rowsHtml = args.items
    .map((i) => {
      const badge = i.out
        ? `<span style="color:#B42318;font-weight:600;">Out of stock</span>`
        : `<span style="color:#B54708;font-weight:600;">Low — ${i.available} left</span>`;
      const ctry = i.country ? ` <span style="color:#9C9892;">(${escape(i.country)})</span>` : "";
      return `<tr><td style="padding:6px 0;border-bottom:1px solid #EFEDE7;">${escape(i.name)}${ctry}</td><td style="padding:6px 0;border-bottom:1px solid #EFEDE7;text-align:right;">${badge}</td></tr>`;
    })
    .join("");
  const rowsText = args.items
    .map((i) => `• ${i.name}${i.country ? ` (${i.country})` : ""} — ${i.out ? "OUT OF STOCK" : `low, ${i.available} left`}`)
    .join("\n");
  return {
    subject: `Inventory alert — ${headline}`,
    html: shell({
      eyebrow: "  Inventory alert",
      title: headline,
      bodyHtml:
        `<p style="margin:0 0 12px 0;">${escape(args.businessName)}, the following product${args.items.length === 1 ? "" : "s"} ${args.items.length === 1 ? "is" : "are"} at or below your stock alert level. Send a new PSN to restock before orders start holding.</p>` +
        `<table style="width:100%;border-collapse:collapse;font-size:14px;margin:8px 0 4px 0;">${rowsHtml}</table>`,
      cta: { label: "Review inventory", href: `${cfg.WEB_PUBLIC_URL}/inventory` },
    }),
    text:
      `Inventory alert — ${headline}\n\n` +
      `${args.businessName}, the following are at or below your stock alert level:\n\n` +
      `${rowsText}\n\n` +
      `Restock: ${cfg.WEB_PUBLIC_URL}/inventory`,
  };
}

export function depositReceiptTemplate(args: { amountCents: number; balanceAfterCents: number; reference: string }): RenderedEmail {
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  const balance = `$${(args.balanceAfterCents / 100).toFixed(2)}`;
  return {
    subject: `Deposit received — ${amount}`,
    html: shell({
      eyebrow: "  Wallet receipt",
      title: `${amount} added to your wallet`,
      bodyHtml: `<p style="margin:0 0 12px 0;">Your deposit of <strong>${amount}</strong> has cleared. New balance: <strong>${balance}</strong>.</p>
        <p style="margin:0 0 12px 0;font-family:'JetBrains Mono',monospace;font-size:13px;color:#777270;">Reference: ${escape(args.reference)}</p>`,
      cta: { label: "Open wallet", href: `${cfg.WEB_PUBLIC_URL}/wallet` },
    }),
    text:
      `Deposit received — ${amount}\n\n` +
      `Your deposit of ${amount} has cleared. New balance: ${balance}.\n` +
      `Reference: ${args.reference}\n\n` +
      `Open wallet: ${cfg.WEB_PUBLIC_URL}/wallet`,
  };
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

export function orderShippedTemplate(args: { orderRef: string; carrier: string; trackingNumber: string; orderId: string }): RenderedEmail {
  return {
    subject: `Order ${args.orderRef} shipped`,
    html: shell({
      eyebrow: "  Order shipped",
      title: `Order ${args.orderRef} is on its way`,
      bodyHtml: `<p style="margin:0 0 12px 0;">${escape(args.carrier)} picked it up. Tracking number:</p>
        <p style="margin:0 0 12px 0;font-family:'JetBrains Mono',monospace;font-size:14px;color:#0A0A0A;">${escape(args.trackingNumber)}</p>`,
      cta: { label: "View order", href: `${cfg.WEB_PUBLIC_URL}/orders/${encodeURIComponent(args.orderId)}` },
    }),
    text:
      `Order ${args.orderRef} shipped\n\n` +
      `${args.carrier} picked it up. Tracking: ${args.trackingNumber}\n\n` +
      `View order: ${cfg.WEB_PUBLIC_URL}/orders/${args.orderId}`,
  };
}

export function orderDeliveredTemplate(args: { orderRef: string; orderId: string }): RenderedEmail {
  return {
    subject: `Order ${args.orderRef} delivered`,
    html: shell({
      eyebrow: "  Order delivered",
      title: `Order ${args.orderRef} was delivered`,
      bodyHtml: `<p style="margin:0 0 12px 0;">The carrier marked the package delivered.</p>`,
      cta: { label: "View order", href: `${cfg.WEB_PUBLIC_URL}/orders/${encodeURIComponent(args.orderId)}` },
    }),
    text:
      `Order ${args.orderRef} delivered\n\n` +
      `The carrier marked the package delivered.\n\n` +
      `View order: ${cfg.WEB_PUBLIC_URL}/orders/${args.orderId}`,
  };
}

// ---------------------------------------------------------------------------
// Customer-facing shipment tracking (sent to the ORDER RECIPIENT, not the
// vendor) for non-storefront orders — e.g. orders pushed through the
// integration API. Storefront buyers get their own tracking email from the
// storefront shipment sync, so the webhook skips those to avoid double-sends.
// ---------------------------------------------------------------------------

/**
 * Join vendor business names into a natural phrase for the customer email:
 *   []                      → "Your order"
 *   ["dishie"]              → "Your dishie order"
 *   ["dishie","Sheye"]      → "Your dishie and Sheye orders"
 *   ["dishie","Sheye","511"]→ "Your dishie, Sheye and 511 orders"
 * The customer sees which vendor(s) the package is from, which they asked for
 * so a buyer who ordered from several shops recognises what's arriving.
 */
function vendorOrderPhrase(vendorNames: string[] | undefined): { subjectNoun: string; lead: string; verb: string } {
  const names = Array.from(new Set((vendorNames ?? []).map((n) => n.trim()).filter(Boolean)));
  if (names.length === 0) return { subjectNoun: "order", lead: "Your order", verb: "is" };
  const list =
    names.length === 1
      ? names[0]!
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
  const plural = names.length > 1;
  return {
    subjectNoun: plural ? "orders" : "order",
    lead: `Your ${list} ${plural ? "orders" : "order"}`,
    verb: plural ? "are" : "is",
  };
}

export function customerOrderShippedTemplate(args: {
  recipientName: string | null;
  carrier: string;
  trackingNumber: string;
  /** Vendor business name(s) whose products are in this shipment. */
  vendorNames?: string[];
}): RenderedEmail {
  const hi = args.recipientName?.trim() ? `Hi ${args.recipientName.trim()},` : "Hi there,";
  const { lead, verb } = vendorOrderPhrase(args.vendorNames);
  const carrierLine = args.carrier?.trim() ? `${args.carrier.trim()} has your package. ` : "";
  const trackUrl = `${cfg.WEB_PUBLIC_URL}/track/${encodeURIComponent(args.trackingNumber)}`;
  const headline = `${lead} ${verb} on the way`;
  return {
    subject: headline,
    html: shell({
      eyebrow: "  Shipped",
      title: headline,
      bodyHtml: `<p style="margin:0 0 12px 0;">${escape(hi)}</p>
        <p style="margin:0 0 12px 0;">${escape(`${lead} ${verb} on the way. `)}${escape(carrierLine)}Here are your tracking details:</p>
        <p style="margin:0 0 12px 0;font-family:'JetBrains Mono',monospace;font-size:14px;color:#0A0A0A;">${escape(args.trackingNumber)}</p>`,
      cta: { label: "Track your package", href: trackUrl },
    }),
    text:
      `${hi}\n\n` +
      `${lead} ${verb} on the way. ${carrierLine}Here are your tracking details: ${args.trackingNumber}\n\n` +
      `Track your package: ${trackUrl}`,
  };
}

export function customerOrderDeliveredTemplate(args: {
  recipientName: string | null;
  trackingNumber: string;
}): RenderedEmail {
  // Client Dec task #6: the delivered email ends at the delivered confirmation —
  // nothing after it (no "if you can't find it…" line, no tracking CTA).
  void args.trackingNumber;
  const hi = args.recipientName?.trim() ? `Hi ${args.recipientName.trim()},` : "Hi there,";
  return {
    subject: "Your order has been delivered",
    html: shell({
      eyebrow: "  Delivered",
      title: "Your order has been delivered",
      bodyHtml: `<p style="margin:0 0 12px 0;">${escape(hi)}</p>
        <p style="margin:0 0 12px 0;">Your order has been delivered.</p>`,
    }),
    text: `${hi}\n\nYour order has been delivered.`,
  };
}

// ---------------------------------------------------------------------------
// Team
// ---------------------------------------------------------------------------

export function teamInviteTemplate(args: { businessName: string; inviterEmail: string; acceptUrl: string }): RenderedEmail {
  return {
    subject: `Join ${args.businessName} on USA Errands`,
    html: shell({
      eyebrow: "  Team invitation",
      title: `${escape(args.businessName)} invited you to USA Errands`,
      bodyHtml: `<p style="margin:0 0 12px 0;"><strong>${escape(args.inviterEmail)}</strong> added you as a sub-user. Accept the invite to set a password and enrol two-factor authentication.</p>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">The link expires in 24 hours and only works once.</p>`,
      cta: { label: "Accept invite", href: args.acceptUrl },
    }),
    text:
      `${args.businessName} invited you to USA Errands\n\n` +
      `${args.inviterEmail} added you as a sub-user. Open this link within 24 hours:\n${args.acceptUrl}\n\n` +
      `If you weren't expecting this, ignore the email.`,
  };
}

// ---------------------------------------------------------------------------
// Returns
// ---------------------------------------------------------------------------

export function returnAuthorizedTemplate(args: {
  rmaCode: string;
  orderRef: string;
  trackingNumber: string | null;
  /**
   * Shippo-hosted PDF URL for the prepaid inbound shipping label.
   * Optional because Shippo may not have returned it yet at the
   * moment of authorisation (the service swallows label-purchase
   * failures and an admin attaches it later). When present, render
   * a "Download return label" CTA so the vendor can forward it
   * straight to their customer without opening the portal.
   */
  inboundLabelUrl?: string | null;
}): RenderedEmail {
  // Client correction: USA Errands does NOT provide prepaid labels and does NOT
  // refund to the wallet, so this email no longer mentions a label to forward,
  // inbound tracking, or a wallet refund. (trackingNumber / inboundLabelUrl stay
  // in the signature for call-site compatibility but are intentionally unused.)
  void args.trackingNumber;
  void args.inboundLabelUrl;

  const portalLine = `<p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">Manage this RMA in the <a href="${cfg.WEB_PUBLIC_URL}/returns" style="color:#9C9892;text-decoration:underline;">vendor portal</a>.</p>`;

  return {
    subject: `Return ${args.rmaCode} authorised`,
    html: shell({
      eyebrow: "  Return authorised",
      title: `RMA ${args.rmaCode} is open`,
      bodyHtml: `<p style="margin:0 0 12px 0;">A return against order <strong>${escape(args.orderRef)}</strong> is now authorised.</p>
        <p style="margin:0 0 12px 0;">When the package arrives at our warehouse we'll inspect and process as instructed by you.</p>
        ${portalLine}`,
      cta: { label: "View in portal", href: `${cfg.WEB_PUBLIC_URL}/returns` },
    }),
    text:
      `Return ${args.rmaCode} authorised\n\n` +
      `A return against order ${args.orderRef} is now authorised.\n\n` +
      `When the package arrives at our warehouse we'll inspect and process as instructed by you.\n\n` +
      `Manage in portal: ${cfg.WEB_PUBLIC_URL}/returns`,
  };
}

export function returnRefundedTemplate(args: { rmaCode: string; netRefundCents: number; balanceAfterCents: number }): RenderedEmail {
  const refund = `$${(args.netRefundCents / 100).toFixed(2)}`;
  const balance = `$${(args.balanceAfterCents / 100).toFixed(2)}`;
  return {
    subject: `Return ${args.rmaCode} refunded — ${refund}`,
    html: shell({
      eyebrow: "  Return refunded",
      title: `${refund} refunded to your wallet`,
      bodyHtml: `<p style="margin:0 0 12px 0;">RMA <strong>${escape(args.rmaCode)}</strong> has been resolved. Your wallet balance is now <strong>${balance}</strong>.</p>`,
      cta: { label: "Open wallet", href: `${cfg.WEB_PUBLIC_URL}/wallet` },
    }),
    text:
      `Return ${args.rmaCode} refunded — ${refund}\n\n` +
      `RMA ${args.rmaCode} has been resolved. Wallet balance: ${balance}.\n\n` +
      `Open wallet: ${cfg.WEB_PUBLIC_URL}/wallet`,
  };
}

// ---------------------------------------------------------------------------
// Personal Shopper — public buyer flow
// ---------------------------------------------------------------------------
//
// All shopper emails go to the buyer's email (no User row). The thread URL
// is the magic-link form: WEB_PUBLIC_URL/shopper/r/<token>. Tokens are 60-day
// long-lived and tracked at the DB level — see ShopperTokenService.

function shopperThreadUrl(token: string): string {
  return `${cfg.WEB_PUBLIC_URL}/shopper/r/${encodeURIComponent(token)}`;
}

function shopperPayUrl(checkoutUrl: string): string {
  // Stripe Checkout URLs are full URLs we just pass through. Encoded once.
  return checkoutUrl;
}

/**
 * Prepend a shopper request's reference to a rendered email so it shows
 * up in the subject ("[SHP-000042] …") and as a small label inside the
 * body. Saves us repeating the same string-concat in every template.
 *
 * Why brackets in the subject? Mail clients group by subject prefix in
 * threading, so [SHP-000042] also helps the buyer's inbox visually
 * group all the emails about the same order.
 */
function withShopperReference(
  rendered: RenderedEmail,
  reference: string,
  parentReference?: string | null,
): RenderedEmail {
  const refLineHtml = parentReference
    ? `<div style="margin:0 0 16px 0;font-family:'JetBrains Mono',monospace;font-size:11px;color:#777270;letter-spacing:1.4px;text-transform:uppercase;">Order ${escape(reference)} · addition to ${escape(parentReference)}</div>`
    : `<div style="margin:0 0 16px 0;font-family:'JetBrains Mono',monospace;font-size:11px;color:#777270;letter-spacing:1.4px;text-transform:uppercase;">Order ${escape(reference)}</div>`;
  const refLineText = parentReference
    ? `Order ${reference} · addition to ${parentReference}\n\n`
    : `Order ${reference}\n\n`;
  return {
    subject: `[${reference}] ${rendered.subject}`,
    // Inject the reference line right before the first <p> in the body
    // by prepending — every template's body starts with content directly,
    // not extra padding, so this lands at the top of the readable area.
    html: rendered.html.replace(
      /<td style="padding:0 32px 16px 32px;font-size:15px;line-height:1.6;color:#3A3A3A;">\s*/,
      (m) => `${m}${refLineHtml}`,
    ),
    text: refLineText + rendered.text,
  };
}

export function shopperIntakeReceivedTemplate(args: {
  reference: string;
  parentReference?: string | null;
  threadToken: string;
  /** Stripe Checkout URL. Empty string when the buyer is on the WIRE rail. */
  intakePayUrl: string;
  intakeTotalCents: number;
  /**
   * which rail the server placed this request on.
   * "WIRE" swaps the call-to-action from "pay securely" to "verify ID +
   * receive bank instructions on your private order page". Defaults to
   * "STRIPE" so legacy callers stay on the original copy.
   */
  paymentMethod?: "STRIPE" | "WIRE";
}): RenderedEmail {
  const total = `$${(args.intakeTotalCents / 100).toFixed(2)}`;
  const threadUrl = shopperThreadUrl(args.threadToken);
  const isWire = args.paymentMethod === "WIRE";

  const base: RenderedEmail = isWire
    ? {
        subject: `Your USA Errands shopper request — ${total}`,
        html: shell({
          eyebrow: "  Shopper request",
          title: "Your request is in.",
          bodyHtml: `<p style="margin:0 0 12px 0;">Thanks for using USA Errands. Open your private order page to finish — we'll guide you through any verification and let you choose how to pay. We start sourcing as soon as your payment is confirmed.</p>
            <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">Your request total is <strong>${total}</strong>.</p>
            <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">Want to add more items later? Use the order reference above when you submit a new request and we'll link them.</p>`,
          cta: { label: "Open your order page", href: threadUrl },
        }),
        text:
          `Your USA Errands shopper request — ${total}\n\n` +
          `Thanks for using USA Errands. Open your private order page to finish — we'll guide you through any verification and let you choose how to pay. We start sourcing as soon as your payment is confirmed.\n\n` +
          `Your request total is ${total}.\n\n` +
          `Open your order page: ${threadUrl}`,
      }
    : {
        subject: `Your USA Errands shopper request — ${total}`,
        html: shell({
          eyebrow: "  Shopper request",
          title: "Your request is in. One step to finish.",
          bodyHtml: `<p style="margin:0 0 12px 0;">Thanks for using USA Errands. To start procurement we need the upfront amount of <strong>${total}</strong>.</p>
            <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">After we buy your items we'll either send a small follow-up invoice for the actual cost difference + shipping, or refund the difference. Either way, you'll see it in this thread.</p>
            <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">Want to add more items later? Use the order reference above when you submit a new request and we'll link them.</p>`,
          cta: { label: `Pay ${total} securely`, href: shopperPayUrl(args.intakePayUrl) },
        }),
        text:
          `Your USA Errands shopper request — ${total}\n\n` +
          `Thanks for using USA Errands. To start procurement we need the upfront amount of ${total}.\n\n` +
          `Pay securely: ${args.intakePayUrl}\n\n` +
          `Open your request thread anytime: ${threadUrl}\n\n` +
          `To add more items later, submit a new request and reference this order number.`,
      };
  return withShopperReference(base, args.reference, args.parentReference);
}

export function shopperIntakePaidTemplate(args: {
  reference: string;
  threadToken: string;
  intakeTotalCents: number;
}): RenderedEmail {
  const total = `$${(args.intakeTotalCents / 100).toFixed(2)}`;
  const base: RenderedEmail = {
    subject: `Payment received — ${total}`,
    html: shell({
      eyebrow: "  Payment received",
      title: "Got it — we're on it.",
      bodyHtml: `<p style="margin:0 0 12px 0;">We've received your payment of <strong>${total}</strong> and are starting procurement now.</p>
        <p style="margin:0 0 12px 0;">You'll get an update in your thread when we have item updates or a shipping quote.</p>`,
      cta: { label: "Open your thread", href: shopperThreadUrl(args.threadToken) },
    }),
    text:
      `Payment received — ${total}\n\n` +
      `We've received your payment and are starting procurement now.\n\n` +
      `Open your thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

export function shopperNewMessageTemplate(args: {
  reference: string;
  threadToken: string;
  preview: string;
}): RenderedEmail {
  const trimmed = args.preview.length > 280 ? `${args.preview.slice(0, 280)}…` : args.preview;
  const base: RenderedEmail = {
    subject: "New message from USA Errands",
    html: shell({
      eyebrow: "  New message",
      title: "USA Errands replied to your request",
      bodyHtml: `<blockquote style="margin:0 0 16px 0;padding:12px 16px;background:#F1EFE9;border-left:3px solid #C99428;color:#3A3A3A;font-size:14px;">${escape(trimmed)}</blockquote>`,
      cta: { label: "Open thread to reply", href: shopperThreadUrl(args.threadToken) },
    }),
    text:
      `New message from USA Errands\n\n` +
      `${trimmed}\n\n` +
      `Reply in your thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

export function shopperFollowupOwedTemplate(args: {
  reference: string;
  threadToken: string;
  followupPayUrl: string;
  amountCents: number;
  /**
   * Optional HTML/text breakdown produced by ShopperReceiptService.
   * Embedded inline so buyers see how the number was reached without
   * relying on an image src that some email clients (Gmail, Outlook
   * desktop) refuse to render. The image link is also offered as a
   * "view full receipt" button when supplied.
   */
  receiptHtml?: string;
  receiptText?: string;
  receiptImageUrl?: string | null;
}): RenderedEmail {
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  const receiptBody = args.receiptHtml ?? "";
  const receiptImgLink =
    args.receiptImageUrl
      ? `<p style="margin:8px 0 0 0;font-size:12px;color:#777270;">Prefer the visual version? <a href="${escape(args.receiptImageUrl)}" style="color:#777270;text-decoration:underline;">Open the receipt image</a> in your browser.</p>`
      : "";
  const base: RenderedEmail = {
    subject: `Adjustment + shipping invoice — ${amount}`,
    html: shell({
      eyebrow: "  Follow-up invoice",
      title: "Final payment to release shipping",
      bodyHtml: `<p style="margin:0 0 12px 0;">We've finished procurement and confirmed shipping cost. The remaining balance is <strong>${amount}</strong>.</p>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">As soon as this is paid we'll dispatch your package and email tracking.</p>
        ${receiptBody}
        ${receiptImgLink}`,
      cta: { label: `Pay ${amount} securely`, href: shopperPayUrl(args.followupPayUrl) },
    }),
    text:
      `Adjustment + shipping invoice — ${amount}\n\n` +
      `Pay securely: ${args.followupPayUrl}\n\n` +
      (args.receiptText ? `${args.receiptText}\n\n` : "") +
      `Thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

/**
 * Payment instructions email — sent when the buyer picks a payment
 * method on the thread page and clicks "Continue to payment".
 *
 * Why this exists: bank account numbers, Zelle handles, and Cash App
 * tags used to render inline on the buyer thread page. That kept them
 * in the rendered HTML where any browser extension, screen-recording
 * tool, or shoulder-surfer could lift them. Routing the details
 * through email means the buyer has to demonstrate inbox control
 * before seeing them, and the page never has to render them.
 *
 * The HTML escapes every field; we render fields as label/value
 * pairs in a single table so any new field on the admin config side
 * (e.g. a memo line, a SWIFT code) shows up here automatically
 * without template surgery.
 */
export function shopperPaymentInstructionsTemplate(args: {
  reference: string;
  threadToken: string;
  amountCents: number;
  methodLabel: string;
  /**
   * Ordered key/value pairs as the admin config row stored them.
   * Each entry's label has already been humanised by the caller
   * (e.g. "accountNumber" → "Account number") so this template
   * doesn't have to know which method it's rendering.
   */
  details: ReadonlyArray<{ label: string; value: string }>;
}): RenderedEmail {
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  const threadUrl = shopperThreadUrl(args.threadToken);

  // Build the details table HTML. Each row is two cells: label (muted,
  // monospace) on the left, value (ink, monospace for credentials) on
  // the right. Empty arrays render nothing — we still send the email
  // because the buyer needs the "now what" footer either way, but the
  // caller is expected to refuse the send when details are empty.
  const detailsRowsHtml = args.details
    .map(
      (row) => `
        <tr>
          <td style="padding:8px 12px 8px 0;font-family:'JetBrains Mono',Menlo,Consolas,monospace;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#777270;white-space:nowrap;vertical-align:top;">${escape(row.label)}</td>
          <td style="padding:8px 0 8px 0;font-family:'JetBrains Mono',Menlo,Consolas,monospace;font-size:14px;color:#0A0A0A;word-break:break-all;">${escape(row.value)}</td>
        </tr>`,
    )
    .join("");
  const detailsTableHtml = args.details.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin:8px 0 16px 0;border-top:1px solid #E2DFD7;border-bottom:1px solid #E2DFD7;">${detailsRowsHtml}</table>`
    : "";

  // Build the plain-text twin. Same field order; padded label column
  // so long-value lines stay readable in monospaced mail clients.
  const labelWidth = args.details.reduce(
    (max, row) => Math.max(max, row.label.length),
    0,
  );
  const detailsText = args.details
    .map((row) => `  ${row.label.padEnd(labelWidth, " ")}   ${row.value}`)
    .join("\n");

  const base: RenderedEmail = {
    subject: `${args.methodLabel} instructions — ${amount}`,
    html: shell({
      eyebrow: "  Payment instructions",
      title: `Pay ${amount} via ${args.methodLabel}`,
      bodyHtml: `<p style="margin:0 0 12px 0;">You picked <strong>${escape(args.methodLabel)}</strong> for your order. Here are the account details — keep this email private.</p>
        ${detailsTableHtml}
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">Include the reference <strong>${escape(args.reference)}</strong> in your transfer&apos;s note or memo field so we can match the payment as soon as it lands.</p>
        <p style="margin:16px 0 12px 0;">Once you&apos;ve sent the payment, come back to your private order page and upload the bank confirmation / screenshot. We&apos;ll start sourcing your items the moment it clears.</p>`,
      cta: { label: "Upload payment proof", href: threadUrl },
    }),
    text:
      `Pay ${amount} via ${args.methodLabel}\n\n` +
      (detailsText ? `${detailsText}\n\n` : "") +
      `Reference: ${args.reference}\n` +
      `Include this reference in the transfer's memo / note field.\n\n` +
      `When done, upload your payment confirmation:\n${threadUrl}\n`,
  };
  return withShopperReference(base, args.reference);
}

/**
 * shipping invoice email.
 *
 * Fires when admin saves the shipping form for a freight-bearing method
 * (PLATFORM_FREIGHT or BUYER_FORWARDER). The buyer is asked to pay the
 * shipping line via Stripe Checkout before the warehouse releases the
 * package. Pickup + buyer-freight methods skip this entirely.
 *
 * The receipt fragments come from ShopperReceiptService so the same
 * itemised breakdown sits inline (HTML) and in plain text. The image
 * link is offered as a "prefer the visual version" out, mirroring the
 * follow-up + ship templates so the buyer's email stack feels uniform.
 */
export function shopperShippingInvoiceTemplate(args: {
  reference: string;
  threadToken: string;
  shippingPayUrl: string;
  amountCents: number;
  /** Stripe card processing fee added on top (gross-up). Optional for legacy callers. */
  processorFeeCents?: number;
  /** Total the buyer is charged (shipping + fee). Defaults to amountCents when no fee. */
  totalCents?: number;
  shippingMethod: string;
  receiptHtml?: string;
  receiptText?: string;
  receiptImageUrl?: string | null;
}): RenderedEmail {
  const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
  const amount = dollars(args.amountCents);
  const feeCents = args.processorFeeCents ?? 0;
  const totalCents = args.totalCents ?? args.amountCents + feeCents;
  const total = dollars(totalCents);
  const methodLabel =
    args.shippingMethod === "PLATFORM_FREIGHT"
      ? "USA Errands freight"
      : args.shippingMethod === "BUYER_FORWARDER"
        ? "Your nominated forwarder"
        : args.shippingMethod;
  const receiptBody = args.receiptHtml ?? "";
  const receiptImgLink =
    args.receiptImageUrl
      ? `<p style="margin:8px 0 0 0;font-size:12px;color:#777270;">Prefer the visual version? <a href="${escape(args.receiptImageUrl)}" style="color:#777270;text-decoration:underline;">Open the receipt image</a> in your browser.</p>`
      : "";
  // Show the fee breakdown only when a processing fee is actually applied.
  const breakdownHtml =
    feeCents > 0
      ? `<p style="margin:0 0 4px 0;color:#9C9892;font-size:13px;">Shipping &amp; handling: ${amount}</p>
        <p style="margin:0 0 4px 0;color:#9C9892;font-size:13px;">Card processing fee: ${dollars(feeCents)}</p>
        <p style="margin:0 0 12px 0;color:#3A3A3A;font-size:16px;"><strong>Total due: ${total}</strong></p>`
      : `<p style="margin:0 0 12px 0;color:#3A3A3A;font-size:16px;"><strong>Shipping &amp; handling: ${amount}</strong></p>`;
  const breakdownText =
    feeCents > 0
      ? `Shipping & handling: ${amount}\nCard processing fee: ${dollars(feeCents)}\nTotal due: ${total}\n\n`
      : `Amount: ${amount}\n\n`;
  const base: RenderedEmail = {
    subject: `Shipping invoice — ${total}`,
    html: shell({
      eyebrow: "  Shipping invoice",
      title: "One more step before we ship",
      bodyHtml: `<p style="margin:0 0 12px 0;">Your items are at our warehouse. Pay the shipping line to release the package via <strong>${escape(methodLabel)}</strong>.</p>
        ${breakdownHtml}
        <p style="margin:0 0 16px 0;color:#9C9892;font-size:13px;">As soon as this is paid we'll dispatch your package and email tracking.</p>
        ${receiptBody}
        ${receiptImgLink}`,
      cta: { label: `Pay ${total} securely`, href: shopperPayUrl(args.shippingPayUrl) },
    }),
    text:
      `Shipping invoice — ${total}\n\n` +
      `Shipping method: ${methodLabel}\n` +
      breakdownText +
      `Pay securely: ${args.shippingPayUrl}\n\n` +
      (args.receiptText ? `${args.receiptText}\n\n` : "") +
      `Thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

export function shopperRefundIssuedTemplate(args: {
  reference: string;
  threadToken: string;
  amountCents: number;
  receiptHtml?: string;
  receiptText?: string;
  receiptImageUrl?: string | null;
}): RenderedEmail {
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  const receiptBody = args.receiptHtml ?? "";
  const receiptImgLink =
    args.receiptImageUrl
      ? `<p style="margin:8px 0 0 0;font-size:12px;color:#777270;">Prefer the visual version? <a href="${escape(args.receiptImageUrl)}" style="color:#777270;text-decoration:underline;">Open the receipt image</a> in your browser.</p>`
      : "";
  const base: RenderedEmail = {
    subject: `Refund issued — ${amount}`,
    html: shell({
      eyebrow: "  Refund issued",
      title: `${amount} on its way back to your card`,
      bodyHtml: `<p style="margin:0 0 12px 0;">Actual costs came in under your estimate. We've refunded <strong>${amount}</strong> to the card you paid with — most banks settle within 5–10 business days.</p>
        <p style="margin:0 0 12px 0;">Your package will ship as soon as the warehouse picks it up.</p>
        ${receiptBody}
        ${receiptImgLink}`,
      cta: { label: "Open your thread", href: shopperThreadUrl(args.threadToken) },
    }),
    text:
      `Refund issued — ${amount}\n\n` +
      `We've refunded ${amount} to your card. Most banks settle within 5–10 business days.\n\n` +
      (args.receiptText ? `${args.receiptText}\n\n` : "") +
      `Thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

export function shopperShippedTemplate(args: {
  reference: string;
  threadToken: string;
  carrier: string;
  trackingNumber: string;
  receiptHtml?: string;
  receiptText?: string;
  receiptImageUrl?: string | null;
}): RenderedEmail {
  const receiptBody = args.receiptHtml ?? "";
  const receiptImgLink =
    args.receiptImageUrl
      ? `<p style="margin:8px 0 0 0;font-size:12px;color:#777270;">Prefer the visual version? <a href="${escape(args.receiptImageUrl)}" style="color:#777270;text-decoration:underline;">Open the receipt image</a> in your browser.</p>`
      : "";
  const base: RenderedEmail = {
    subject: `Your shopper order shipped via ${args.carrier}`,
    html: shell({
      eyebrow: "  Shipped",
      title: "Package handed to the carrier",
      bodyHtml: `<p style="margin:0 0 12px 0;">${escape(args.carrier)} picked up your package.</p>
        <p style="margin:0 0 12px 0;font-family:'JetBrains Mono',monospace;font-size:14px;color:#0A0A0A;">${escape(args.trackingNumber)}</p>
        ${receiptBody}
        ${receiptImgLink}`,
      cta: { label: "Open your thread", href: shopperThreadUrl(args.threadToken) },
    }),
    text:
      `Your shopper order shipped via ${args.carrier}\n\n` +
      `Tracking: ${args.trackingNumber}\n\n` +
      (args.receiptText ? `${args.receiptText}\n\n` : "") +
      `Thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

export function shopperFollowupPaidTemplate(args: {
  reference: string;
  threadToken: string;
  amountCents: number;
}): RenderedEmail {
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  const base: RenderedEmail = {
    subject: `Final payment received — ${amount}`,
    html: shell({
      eyebrow: "  Final payment received",
      title: "All set — your package ships next.",
      bodyHtml: `<p style="margin:0 0 12px 0;">Thanks — we’ve received the final payment of <strong>${amount}</strong>. Your package is being prepared for dispatch and we’ll email tracking the moment it leaves the warehouse.</p>`,
      cta: { label: "Open your thread", href: shopperThreadUrl(args.threadToken) },
    }),
    text:
      `Final payment received — ${amount}\n\n` +
      `Your package is being prepared for dispatch. Tracking lands in your thread shortly.\n\n` +
      `Thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

export function shopperDeliveredTemplate(args: {
  reference: string;
  threadToken: string;
}): RenderedEmail {
  const base: RenderedEmail = {
    subject: "Your shopper order was delivered",
    html: shell({
      eyebrow: "  Delivered",
      title: "Delivered — thanks for using USA Errands.",
      bodyHtml: `<p style="margin:0 0 12px 0;">The carrier marked your package delivered. If anything is wrong, reply in your thread within 14 days and we’ll help you sort it.</p>`,
      cta: { label: "Open your thread", href: shopperThreadUrl(args.threadToken) },
    }),
    text:
      `Your shopper order was delivered\n\n` +
      `If something’s wrong, reply in your thread within 14 days.\n\n` +
      `Thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

// ---------------------------------------------------------------------------
// PSN — vendor-facing
// ---------------------------------------------------------------------------

export function psnSubmittedTemplate(args: {
  psnId: string;
  lineCount: number;
  onboardingFeeCents: number;
}): RenderedEmail {
  const fee = `$${(args.onboardingFeeCents / 100).toFixed(2)}`;
  return {
    subject: `PSN ${args.psnId.slice(0, 8)} submitted — ${fee} debited`,
    html: shell({
      eyebrow: "  PSN submitted",
      title: "We’re ready for your inbound shipment",
      bodyHtml: `<p style="margin:0 0 12px 0;">Your Pre-Shipment Notice with <strong>${args.lineCount} ${args.lineCount === 1 ? "line" : "lines"}</strong> is in our queue.</p>
        <p style="margin:0 0 12px 0;">Onboarding fee debited from your wallet: <strong>${fee}</strong>.</p>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">We’ll email you again when the package is received and inventory is reflected on your dashboard.</p>`,
      cta: { label: "View PSN", href: `${cfg.WEB_PUBLIC_URL}/psn/${encodeURIComponent(args.psnId)}` },
    }),
    text:
      `PSN ${args.psnId.slice(0, 8)} submitted\n\n` +
      `${args.lineCount} line(s). Onboarding fee debited: ${fee}.\n\n` +
      `View: ${cfg.WEB_PUBLIC_URL}/psn/${args.psnId}`,
  };
}

export function psnReceivedTemplate(args: {
  psnId: string;
  acceptedUnits: number;
  rejectedUnits: number;
}): RenderedEmail {
  const ok = args.acceptedUnits;
  const bad = args.rejectedUnits;
  return {
    subject: `PSN ${args.psnId.slice(0, 8)} received — ${ok} units accepted`,
    html: shell({
      eyebrow: "  Inventory received",
      title: "Your shipment is in the warehouse",
      bodyHtml: `<p style="margin:0 0 12px 0;"><strong>${ok}</strong> units have been accepted into inventory and are reflected on your dashboard.</p>
        ${bad > 0 ? `<p style="margin:0 0 12px 0;color:#C99428;"><strong>${bad}</strong> units were rejected on inspection — see the PSN for details.</p>` : ""}`,
      cta: { label: "Open PSN", href: `${cfg.WEB_PUBLIC_URL}/psn/${encodeURIComponent(args.psnId)}` },
    }),
    text:
      `PSN ${args.psnId.slice(0, 8)} received\n\n` +
      `${ok} units accepted${bad > 0 ? `; ${bad} rejected` : ""}.\n\n` +
      `View: ${cfg.WEB_PUBLIC_URL}/psn/${args.psnId}`,
  };
}

// ---------------------------------------------------------------------------
// Storage box lifecycle — admin-initiated consolidation
// ---------------------------------------------------------------------------

/**
 * Sent when admin marks a vendor's storage box EMPTY, REMOVED, or
 * restores it to ACTIVE. The vendor gets a transparency record of every
 * change the warehouse makes to their footprint, with the admin's note
 * (if any) so they understand the reason without needing to ask.
 *
 * `action` drives the subject + headline copy:
 *   - "marked_empty" → billing stops on the box; row stays for audit.
 *   - "removed"      → consolidated out of warehouse; permanent.
 *   - "restored"     → previously empty/removed box back to billing.
 */
export function storageBoxConsolidatedTemplate(args: {
  action: "marked_empty" | "removed" | "restored";
  tier: string;
  note: string | null;
}): RenderedEmail {
  const tierLabel = args.tier === "X_LARGE" ? "extra-large" : args.tier.toLowerCase();
  const subjects = {
    marked_empty: `One of your ${tierLabel} boxes was marked empty`,
    removed: `One of your ${tierLabel} boxes was removed from billing`,
    restored: `One of your ${tierLabel} boxes is back in active billing`,
  } as const;
  const headlines = {
    marked_empty: "Storage box marked empty",
    removed: "Storage box removed from billing",
    restored: "Storage box restored to active",
  } as const;
  const intros = {
    marked_empty: `Our warehouse team flagged one of your <strong>${escape(tierLabel)}</strong> boxes as empty. Monthly storage billing on it has stopped; the audit record stays in place.`,
    removed: `Our warehouse team consolidated your inventory and removed one of your <strong>${escape(tierLabel)}</strong> boxes from your storage footprint. It will no longer bill.`,
    restored: `Our warehouse team restored one of your <strong>${escape(tierLabel)}</strong> boxes back to active billing. The original 30-day cycle resumes from where it left off (no clock reset).`,
  } as const;
  const noteBlock = args.note
    ? `<p style="margin:12px 0 0 0;color:#666;"><em>Operator note:</em> ${escape(args.note)}</p>`
    : "";
  return {
    subject: subjects[args.action],
    html: shell({
      eyebrow: "  Storage update",
      title: headlines[args.action],
      bodyHtml: `<p style="margin:0 0 12px 0;">${intros[args.action]}</p>${noteBlock}`,
      cta: { label: "View recurring storage", href: `${cfg.WEB_PUBLIC_URL}/wallet/recurring` },
    }),
    text:
      `${headlines[args.action]}\n\n` +
      `${intros[args.action].replace(/<[^>]+>/g, "")}\n` +
      (args.note ? `Operator note: ${args.note}\n` : "") +
      `\nView: ${cfg.WEB_PUBLIC_URL}/wallet/recurring`,
  };
}

// ---------------------------------------------------------------------------
// Orders — vendor-facing
// ---------------------------------------------------------------------------

export function orderCreatedTemplate(args: {
  orderRef: string;
  orderId: string;
  totalChargedCents: number;
  walletBalanceAfterCents: number;
}): RenderedEmail {
  const total = `$${(args.totalChargedCents / 100).toFixed(2)}`;
  const balance = `$${(args.walletBalanceAfterCents / 100).toFixed(2)}`;
  return {
    subject: `Order ${args.orderRef} created — ${total} reserved`,
    html: shell({
      eyebrow: "  Order created",
      title: "Order in fulfillment queue",
      bodyHtml: `<p style="margin:0 0 12px 0;"><strong>${total}</strong> reserved from your wallet (new balance: ${balance}). We’ll email tracking the moment it ships.</p>`,
      cta: { label: "View order", href: `${cfg.WEB_PUBLIC_URL}/orders/${encodeURIComponent(args.orderId)}` },
    }),
    text:
      `Order ${args.orderRef} created — ${total} reserved\n\n` +
      `New wallet balance: ${balance}.\n\n` +
      `View: ${cfg.WEB_PUBLIC_URL}/orders/${args.orderId}`,
  };
}

export function orderInsufficientFundsTemplate(args: {
  shortfallCents: number;
  walletBalanceCents: number;
  requiredCents: number;
}): RenderedEmail {
  const short = `$${(args.shortfallCents / 100).toFixed(2)}`;
  const bal = `$${(args.walletBalanceCents / 100).toFixed(2)}`;
  const req = `$${(args.requiredCents / 100).toFixed(2)}`;
  return {
    subject: `Order rejected — wallet short by ${short}`,
    html: shell({
      eyebrow: "  Wallet shortfall",
      title: "Order couldn’t be created — top up your wallet",
      bodyHtml: `<p style="margin:0 0 12px 0;">An order failed to submit because your wallet balance (<strong>${bal}</strong>) is below the required <strong>${req}</strong>.</p>
        <p style="margin:0 0 12px 0;">Add at least <strong>${short}</strong> to your wallet and re-submit the order from your dashboard.</p>`,
      cta: { label: "Fund wallet", href: `${cfg.WEB_PUBLIC_URL}/wallet/fund` },
    }),
    text:
      `Order rejected — wallet short by ${short}\n\n` +
      `Balance: ${bal}. Required: ${req}.\n\n` +
      `Fund: ${cfg.WEB_PUBLIC_URL}/wallet/fund`,
  };
}

export function orderCancelledTemplate(args: {
  orderRef: string;
  orderId: string;
  reason: string;
  refundedToWalletCents: number;
}): RenderedEmail {
  const refund = `$${(args.refundedToWalletCents / 100).toFixed(2)}`;
  return {
    subject: `Order ${args.orderRef} cancelled`,
    html: shell({
      eyebrow: "  Order cancelled",
      title: `Order ${args.orderRef} was cancelled`,
      bodyHtml: `<p style="margin:0 0 12px 0;"><strong>Reason:</strong> ${escape(args.reason)}.</p>
        ${args.refundedToWalletCents > 0 ? `<p style="margin:0 0 12px 0;"><strong>${refund}</strong> credited back to your wallet.</p>` : ""}`,
      cta: { label: "View order", href: `${cfg.WEB_PUBLIC_URL}/orders/${encodeURIComponent(args.orderId)}` },
    }),
    text:
      `Order ${args.orderRef} cancelled\n\n` +
      `Reason: ${args.reason}\n` +
      (args.refundedToWalletCents > 0 ? `Refunded to wallet: ${refund}\n` : "") +
      `\nView: ${cfg.WEB_PUBLIC_URL}/orders/${args.orderId}`,
  };
}

// ---------------------------------------------------------------------------
// Ops alerts — internal team alerts. Plain styling, action-oriented.
// ---------------------------------------------------------------------------

function opsShell(args: { eyebrow: string; title: string; bodyHtml: string; cta: { label: string; href: string } }): string {
  return shell(args);
}

export function opsNewPsnTemplate(args: {
  psnId: string;
  vendorBusinessName: string;
  lineCount: number;
  onboardingFeeCents: number;
}): RenderedEmail {
  const fee = `$${(args.onboardingFeeCents / 100).toFixed(2)}`;
  return {
    subject: `[OPS] New PSN — ${args.vendorBusinessName} (${fee})`,
    html: opsShell({
      eyebrow: "[Ops] New PSN",
      title: `${escape(args.vendorBusinessName)} submitted PSN ${args.psnId.slice(0, 8)}`,
      bodyHtml: `<p style="margin:0 0 12px 0;">${args.lineCount} line(s); onboarding fee ${fee}.</p>`,
      cta: { label: "Open PSN", href: `${cfg.WEB_PUBLIC_URL}/admin/psn/${encodeURIComponent(args.psnId)}` },
    }),
    text: `[OPS] New PSN from ${args.vendorBusinessName} — ${args.psnId.slice(0, 8)}, ${args.lineCount} line(s), ${fee}.\n${cfg.WEB_PUBLIC_URL}/admin/psn/${args.psnId}`,
  };
}

export function opsNewOrderTemplate(args: {
  orderId: string;
  orderRef: string;
  vendorBusinessName: string;
  lineCount: number;
  totalChargedCents: number;
}): RenderedEmail {
  const total = `$${(args.totalChargedCents / 100).toFixed(2)}`;
  return {
    subject: `[OPS] New order ${args.orderRef} — ${args.vendorBusinessName} (${total})`,
    html: opsShell({
      eyebrow: "[Ops] New order",
      title: `${escape(args.vendorBusinessName)} placed order ${escape(args.orderRef)}`,
      bodyHtml: `<p style="margin:0 0 12px 0;">${args.lineCount} line(s); total charged ${total}.</p>
        <p style="margin:0;color:#666;">Wallet has been debited; stock is reserved. The pick / pack workflow can start.</p>`,
      cta: { label: "Open order", href: `${cfg.WEB_PUBLIC_URL}/admin/orders/${encodeURIComponent(args.orderId)}` },
    }),
    text:
      `[OPS] New order ${args.orderRef} from ${args.vendorBusinessName} — ${args.lineCount} line(s), ${total}.\n` +
      `${cfg.WEB_PUBLIC_URL}/admin/orders/${args.orderId}`,
  };
}

export function opsNewKycTemplate(args: {
  vendorId: string;
  vendorBusinessName: string;
}): RenderedEmail {
  return {
    subject: `[OPS] KYC submitted — ${args.vendorBusinessName}`,
    html: opsShell({
      eyebrow: "[Ops] KYC submitted",
      title: `Review KYC for ${escape(args.vendorBusinessName)}`,
      bodyHtml: `<p style="margin:0 0 12px 0;">A new KYC submission needs review.</p>`,
      cta: { label: "Open vendor", href: `${cfg.WEB_PUBLIC_URL}/admin/vendors/${encodeURIComponent(args.vendorId)}` },
    }),
    text: `[OPS] KYC submitted by ${args.vendorBusinessName}.\n${cfg.WEB_PUBLIC_URL}/admin/vendors/${args.vendorId}`,
  };
}

export function opsNewShopperRequestTemplate(args: {
  requestId: string;
  reference: string;
  parentReference?: string | null;
  buyerEmail: string;
  itemsCount: number;
  intakeTotalCents: number;
}): RenderedEmail {
  const total = `$${(args.intakeTotalCents / 100).toFixed(2)}`;
  const parentLine = args.parentReference
    ? `<p style="margin:0 0 12px 0;color:#C99428;font-size:13px;">Addition to <strong>${escape(args.parentReference)}</strong> — same buyer, ship together if the parent order has not been shipped.</p>`
    : "";
  const parentText = args.parentReference ? `Addition to ${args.parentReference}.\n` : "";
  return {
    subject: `[OPS] [${args.reference}] New shopper request — ${total} (${args.buyerEmail})`,
    html: opsShell({
      eyebrow: `[Ops] ${args.reference}`,
      title: `${args.itemsCount} item(s) — ${total}`,
      bodyHtml: `<p style="margin:0 0 12px 0;">From <strong>${escape(args.buyerEmail)}</strong>. Awaiting intake payment.</p>${parentLine}`,
      cta: { label: "Open request", href: `${cfg.WEB_PUBLIC_URL}/admin/shopper/${encodeURIComponent(args.requestId)}` },
    }),
    text:
      `[OPS] ${args.reference} — New shopper request — ${total} from ${args.buyerEmail}.\n` +
      parentText +
      `${cfg.WEB_PUBLIC_URL}/admin/shopper/${args.requestId}`,
  };
}

export function opsBuyerMessageTemplate(args: {
  requestId: string;
  reference: string;
  buyerEmail: string;
  preview: string;
}): RenderedEmail {
  const trimmed = args.preview.length > 160 ? `${args.preview.slice(0, 160)}…` : args.preview;
  return {
    subject: `[OPS] [${args.reference}] New buyer message — ${args.buyerEmail}`,
    html: opsShell({
      eyebrow: `[Ops] ${args.reference}`,
      title: `Reply needed`,
      bodyHtml: `<blockquote style="margin:0 0 12px 0;padding:8px 12px;background:#F1EFE9;border-left:3px solid #C99428;font-size:13px;">${escape(trimmed)}</blockquote>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">From <strong>${escape(args.buyerEmail)}</strong>.</p>`,
      cta: { label: "Open thread", href: `${cfg.WEB_PUBLIC_URL}/admin/shopper/${encodeURIComponent(args.requestId)}` },
    }),
    text: `[OPS] ${args.reference} — New buyer message from ${args.buyerEmail}: ${trimmed}\n${cfg.WEB_PUBLIC_URL}/admin/shopper/${args.requestId}`,
  };
}

// ---------------------------------------------------------------------------

export function shopperCancelledTemplate(args: {
  reference: string;
  threadToken: string;
  refundedAmountCents: number;
  reason: string;
}): RenderedEmail {
  const refunded = args.refundedAmountCents > 0
    ? ` We’ve refunded <strong>$${(args.refundedAmountCents / 100).toFixed(2)}</strong> to your card — most banks settle within 5–10 business days.`
    : "";
  const base: RenderedEmail = {
    subject:
      args.refundedAmountCents > 0
        ? `Request cancelled — $${(args.refundedAmountCents / 100).toFixed(2)} refunded`
        : "Your shopper request was cancelled",
    html: shell({
      eyebrow: "  Cancelled",
      title: "Your request was cancelled.",
      bodyHtml: `<p style="margin:0 0 12px 0;">Your USA Errands shopper request has been cancelled.${refunded}</p>
        <p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;"><strong>Reason from our team:</strong> ${escape(args.reason)}</p>
        <p style="margin:0 0 12px 0;">If you have questions, reply in your thread.</p>`,
      cta: { label: "Open your thread", href: shopperThreadUrl(args.threadToken) },
    }),
    text:
      `Your shopper request was cancelled\n\n` +
      (args.refundedAmountCents > 0
        ? `Refund issued: $${(args.refundedAmountCents / 100).toFixed(2)}. Most banks settle within 5–10 business days.\n\n`
        : "") +
      `Reason: ${args.reason}\n\n` +
      `Thread: ${shopperThreadUrl(args.threadToken)}`,
  };
  return withShopperReference(base, args.reference);
}

// ---------------------------------------------------------------------------
// Marketing — Pricing guide delivery
//
// Sent in response to the public /pricing page "Get our full price guide"
// form. The PDF lives in the Next.js web app's public/ folder (served by
// Vercel's CDN), so the email carries a one-click download link rather
// than a large attachment. Benefits:
//   - email size stays small (link, not a 460 KB binary)
//   - Gmail / Outlook preview the PDF inline via their own URL handlers
//   - no backend-image bundling required
//
// `downloadUrl` MUST be an absolute https:// URL the recipient can hit
// without authentication. It is escape()'d before landing in any href
// attribute below.
// ---------------------------------------------------------------------------

export function pricingGuideTemplate(args: {
  businessName: string;
  downloadUrl: string;
}): RenderedEmail {
  const businessName = args.businessName.trim() || "there";
  return {
    subject: "Your USA Errands pricing guide",
    html: shell({
      eyebrow: "  Pricing guide",
      title: "Here's our full pricing guide",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">Hi ${escape(businessName)},</p>` +
        `<p style="margin:0 0 12px 0;">Thanks for your interest in USA Errands. Click the button below to download the full pricing guide as a PDF — it covers per-box storage, pallet pricing, fulfillment, receiving, and our pallet rules.</p>` +
       
        `<p style="margin:0 0 12px 0;">If you'd like a walk-through or a custom quote for higher volume, just reply to this email.</p>` +
        `<p style="margin:16px 0 0 0;color:#9C9892;font-size:13px;">— The USA Errands team</p>`,
      cta: { label: "Download the price guide", href: args.downloadUrl },
    }),
    text:
      `Hi ${businessName},\n\n` +
      `Thanks for your interest in USA Errands. Download the full pricing guide as a PDF here:\n` +
      `${args.downloadUrl}\n\n` +


      `If you'd like a walk-through or a custom quote for higher volume, just reply to this email.\n\n` +
      `— The USA Errands team`,
  };
}

/**
 * Storefront buyer — return request received.
 */
export function storefrontReturnReceivedTemplate(args: {
  reference: string;
  orderReference: string;
  storeName: string;
  buyerName?: string | null;
  /** Link that cancels this open return request (one-click, no login). */
  cancelUrl?: string;
  /** Expected refund if approved: merchandise − processing fee = net. */
  breakdown?: { grossCents: number; feeCents: number; netCents: number };
}): RenderedEmail {
  const hi = args.buyerName ? `Hi ${escape(args.buyerName)},` : "Hi there,";
  const money = (c: number) => `$${(c / 100).toFixed(2)}`;
  const b = args.breakdown;
  // Expected-refund table: what they paid for the item(s), less the Flutterwave
  // processing fee, equals what they'd get back (shipping is not refundable).
  const breakdownHtml = b
    ? `<div style="margin:0 0 12px 0;border:1px solid #E7E3DC;border-radius:10px;overflow:hidden;">` +
      `<div style="padding:10px 14px;background:#FAF8F4;font-size:13px;font-weight:600;color:#2A2A2A;">If approved, your expected refund</div>` +
      `<table role="presentation" width="100%" style="border-collapse:collapse;font-size:13px;color:#2A2A2A;">` +
      `<tr><td style="padding:8px 14px;">Merchandise</td><td align="right" style="padding:8px 14px;">${money(b.grossCents)}</td></tr>` +
      `<tr><td style="padding:8px 14px;color:#9C9892;">Processing fee (non-refundable)</td><td align="right" style="padding:8px 14px;color:#9C9892;">\u2212${money(b.feeCents)}</td></tr>` +
      `<tr><td style="padding:10px 14px;border-top:1px solid #E7E3DC;font-weight:700;">Expected refund</td><td align="right" style="padding:10px 14px;border-top:1px solid #E7E3DC;font-weight:700;">${money(b.netCents)}</td></tr>` +
      `</table></div>` +
      `<p style="margin:0 0 12px 0;color:#9C9892;font-size:12px;">Shipping is not refundable. Final amount is confirmed after our team inspects the returned item(s).</p>`
    : "";
  const cancelHtml = args.cancelUrl
    ? `<p style="margin:0 0 12px 0;">Changed your mind? You can <a href="${escape(args.cancelUrl)}" style="color:#2A2A2A;text-decoration:underline;">cancel this return request</a> while it's still being reviewed.</p>`
    : "";
  const breakdownText = b
    ? `\n\nIf approved, your expected refund:\n` +
      `  Merchandise: ${money(b.grossCents)}\n` +
      `  Processing fee (non-refundable): -${money(b.feeCents)}\n` +
      `  Expected refund: ${money(b.netCents)}\n` +
      `Shipping is not refundable. Final amount confirmed after inspection.`
    : "";
  const cancelText = args.cancelUrl
    ? `\n\nChanged your mind? Cancel this return while it's under review: ${args.cancelUrl}`
    : "";
  return {
    subject: `We received your return request (${args.reference})`,
    html: shell({
      eyebrow: "  Return requested",
      title: "Your return request is in",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">${hi}</p>` +
        `<p style="margin:0 0 12px 0;">We've received your return request <strong>${escape(args.reference)}</strong> for order <strong>${escape(args.orderReference)}</strong> from ${escape(args.storeName)}. Our team will review it and email you the outcome.</p>` +
        breakdownHtml +
        cancelHtml +
        `<p style="margin:16px 0 0 0;color:#9C9892;font-size:13px;">— The USA Errands team</p>`,
    }),
    text:
      `${args.buyerName ? `Hi ${args.buyerName},` : "Hi there,"}\n\n` +
      `We've received your return request ${args.reference} for order ${args.orderReference} from ${args.storeName}. ` +
      `We'll review it and email you the outcome.` +
      breakdownText +
      cancelText +
      `\n\n— The USA Errands team`,
  };
}

/**
 * Storefront buyer — return request declined.
 */
export function storefrontReturnRejectedTemplate(args: {
  reference: string;
  storeName: string;
  note?: string | null;
  buyerName?: string | null;
}): RenderedEmail {
  const hi = args.buyerName ? `Hi ${escape(args.buyerName)},` : "Hi there,";
  return {
    subject: `Update on your return request ${args.reference}`,
    html: shell({
      eyebrow: "  Return update",
      title: "About your return request",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">${hi}</p>` +
        `<p style="margin:0 0 12px 0;">We've reviewed your return request <strong>${escape(args.reference)}</strong> and can't approve it at this time.</p>` +
        (args.note ? `<p style="margin:0 0 12px 0;color:#2A2A2A;">${escape(args.note)}</p>` : "") +
        `<p style="margin:16px 0 0 0;color:#9C9892;font-size:13px;">Reply to this email if you have questions. — The USA Errands team</p>`,
    }),
    text:
      `${args.buyerName ? `Hi ${args.buyerName},` : "Hi there,"}\n\n` +
      `We've reviewed your return request ${args.reference} and can't approve it at this time.` +
      (args.note ? `\n\n${args.note}` : "") +
      `\n\nReply to this email if you have questions. — The USA Errands team`,
  };
}

/**
 * Storefront buyer — refund issued.
 */
export function storefrontRefundTemplate(args: {
  reference: string;
  storeName: string;
  amountCents: number;
  buyerName?: string | null;
}): RenderedEmail {
  const hi = args.buyerName ? `Hi ${escape(args.buyerName)},` : "Hi there,";
  const amount = `$${(args.amountCents / 100).toFixed(2)}`;
  return {
    subject: `Refund issued for order ${args.reference}`,
    html: shell({
      eyebrow: "  Refund issued",
      title: "Your refund is on the way",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">${hi}</p>` +
        `<p style="margin:0 0 12px 0;">We've refunded <strong>${escape(amount)}</strong> for your order <strong>${escape(args.reference)}</strong> from ${escape(args.storeName)}. It should appear on your original payment method within a few business days.</p>` +
        `<p style="margin:16px 0 0 0;color:#9C9892;font-size:13px;">— The USA Errands team</p>`,
    }),
    text:
      `${args.buyerName ? `Hi ${args.buyerName},` : "Hi there,"}\n\n` +
      `We've refunded ${amount} for your order ${args.reference} from ${args.storeName}. ` +
      `It should appear on your original payment method within a few business days.\n\n` +
      `— The USA Errands team`,
  };
}

/**
 * Buyer order confirmation + receipt (marketplace). Sent when payment is
 * confirmed. Lists each store's sub-order and the amount paid — the buyer's
 * proof of purchase. A cart may have several sub-orders (one per store); a
 * single-store order passes one.
 */
export function storefrontOrderConfirmedTemplate(args: {
  buyerName?: string | null;
  orders: Array<{ reference: string; storeName?: string | null; totalCents: number }>;
  /**
   * The exact items the buyer bought — rendered with a product picture
   * beside the name, qty and line price (mirrors the web receipt). When
   * empty, the email falls back to the per-store summary.
   */
  items?: Array<{
    storeName?: string | null;
    name: string;
    variant?: string | null;
    qty: number;
    unitRetailCents: number;
    imageUrl?: string | null;
  }>;
  grandTotalCents: number;
}): RenderedEmail {
  const hi = args.buyerName ? `Hi ${escape(args.buyerName)},` : "Hi there,";
  const money = (c: number) =>
    `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const refList = args.orders.map((o) => o.reference).join(", ");
  const items = args.items ?? [];

  // A 56px product thumbnail beside each line. Falls back to a neutral
  // placeholder tile when the product has no image, so the layout never
  // collapses. Email clients ignore CSS background on <td> inconsistently,
  // so the placeholder is a bordered empty cell.
  const thumb = (url?: string | null): string =>
    url
      ? `<img src="${escape(url)}" width="56" height="56" alt="" style="width:56px;height:56px;border-radius:6px;object-fit:cover;border:1px solid #E2DFD7;display:block;" />`
      : `<div style="width:56px;height:56px;border-radius:6px;border:1px solid #E2DFD7;background:#F5F3EE;"></div>`;

  // Group lines under their store so a multi-vendor cart reads like the
  // on-site receipt (store header, then its items).
  const byStore = new Map<string, typeof items>();
  for (const it of items) {
    const key = it.storeName ?? "Your order";
    const list = byStore.get(key) ?? [];
    list.push(it);
    byStore.set(key, list);
  }

  const itemBlocks = Array.from(byStore.entries())
    .map(([store, lines]) => {
      const storeHead =
        byStore.size > 1
          ? `<tr><td colspan="2" style="padding:14px 0 4px 0;font-family:'JetBrains Mono',monospace;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#777270;">${escape(store)}</td></tr>`
          : "";
      const rows = lines
        .map((l) => {
          const lineTotal = money(l.unitRetailCents * l.qty);
          const variant =
            l.variant && l.variant.trim() && l.variant.toUpperCase() !== "STD"
              ? ` · ${escape(l.variant)}`
              : "";
          return (
            `<tr>` +
            `<td style="padding:8px 0;vertical-align:top;width:56px;">${thumb(l.imageUrl)}</td>` +
            `<td style="padding:8px 0 8px 12px;vertical-align:top;">` +
            `<div style="color:#0A0A0A;font-weight:600;">${escape(l.name)}</div>` +
            `<div style="color:#777270;font-size:13px;margin-top:2px;">Qty ${l.qty}${variant}</div>` +
            `</td>` +
            `<td style="padding:8px 0;vertical-align:top;text-align:right;color:#0A0A0A;white-space:nowrap;">${lineTotal}</td>` +
            `</tr>`
          );
        })
        .join("");
      return storeHead + rows;
    })
    .join("");

  // Fallback summary (used only when no item detail is available, e.g. a
  // legacy order) — the old per-store total layout.
  const summaryRows = args.orders
    .map(
      (o) =>
        `<tr><td style="padding:6px 0;color:#3A3A3A;">${escape(o.storeName ?? "Order")} · <span style="font-family:'JetBrains Mono',monospace;font-size:12px;color:#777270;">${escape(o.reference)}</span></td>` +
        `<td style="padding:6px 0;text-align:right;color:#0A0A0A;">${money(o.totalCents)}</td></tr>`,
    )
    .join("");

  const receiptTable =
    items.length > 0
      ? `<table style="width:100%;border-collapse:collapse;margin:8px 0 4px 0;">${itemBlocks}` +
        `<tr><td colspan="2" style="padding:12px 0 0 0;border-top:1px solid #E2DFD7;font-weight:600;color:#0A0A0A;">Total paid</td>` +
        `<td style="padding:12px 0 0 0;border-top:1px solid #E2DFD7;text-align:right;font-weight:600;color:#0A0A0A;white-space:nowrap;">${money(args.grandTotalCents)}</td></tr></table>`
      : `<table style="width:100%;border-collapse:collapse;margin:8px 0 4px 0;">${summaryRows}` +
        `<tr><td style="padding:10px 0 0 0;border-top:1px solid #E2DFD7;font-weight:600;color:#0A0A0A;">Total paid</td>` +
        `<td style="padding:10px 0 0 0;border-top:1px solid #E2DFD7;text-align:right;font-weight:600;color:#0A0A0A;">${money(args.grandTotalCents)}</td></tr></table>`;

  const textLines =
    items.length > 0
      ? items
          .map(
            (l) =>
              `  ${l.name}${l.variant && l.variant.toUpperCase() !== "STD" ? ` (${l.variant})` : ""} × ${l.qty} — ${money(l.unitRetailCents * l.qty)}`,
          )
          .join("\n")
      : args.orders.map((o) => `  ${o.storeName ?? "Order"} · ${o.reference}: ${money(o.totalCents)}`).join("\n");

  return {
    subject: `Your USA Errands order is confirmed (${refList})`,
    html: shell({
      eyebrow: "  Order confirmed",
      title: "Thanks — your payment went through",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">${hi}</p>` +
        `<p style="margin:0 0 12px 0;">We've received your payment and your order is confirmed. Here's your receipt:</p>` +
        receiptTable +
        `<p style="margin:16px 0 12px 0;">Your delivery is included. We'll email you tracking as soon as it ships.</p>` +
        `<p style="margin:16px 0 0 0;color:#9C9892;font-size:13px;">— The USA Errands team</p>`,
    }),
    text:
      `${args.buyerName ? `Hi ${args.buyerName},` : "Hi there,"}\n\n` +
      `We've received your payment and your order is confirmed. Receipt:\n\n` +
      textLines +
      `\n\nTotal paid: ${money(args.grandTotalCents)}\n\n` +
      `Your delivery is included. We'll email you tracking as soon as it ships.\n\n` +
      `— The USA Errands team`,
  };
}

/**
 * Buyer "finish your payment" — sent for an order left unpaid (PENDING_PAYMENT)
 * before the abandoned-cart sweep cancels it. The link reopens the hosted
 * checkout via the /marketplace/pay resume page.
 */
export function storefrontResumePaymentTemplate(args: {
  reference: string;
  payUrl: string;
  buyerName?: string | null;
}): RenderedEmail {
  const hi = args.buyerName ? `Hi ${escape(args.buyerName)},` : "Hi there,";
  return {
    subject: `Finish your payment — order ${args.reference}`,
    html: shell({
      eyebrow: "  Payment pending",
      title: "Your order is reserved — finish paying",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">${hi}</p>` +
        `<p style="margin:0 0 12px 0;">Your order <strong>${escape(args.reference)}</strong> is being held for you, but payment hasn't come through yet. Tap below to complete it before the hold expires.</p>` +
        `<p style="margin:0 0 12px 0;color:#9C9892;font-size:13px;">If you've already paid, you can ignore this.</p>`,
      cta: { label: "Complete payment", href: args.payUrl },
    }),
    text:
      `${args.buyerName ? `Hi ${args.buyerName},` : "Hi there,"}\n\n` +
      `Your order ${args.reference} is reserved but not yet paid. Complete payment here before the hold expires:\n${args.payUrl}\n\n` +
      `If you've already paid, ignore this.`,
  };
}

/**
 * Vendor "you made a sale" — sent to the vendor's active users when a paid
 * marketplace/storefront order comes in. USA Errands fulfils it; the vendor's
 * only job is to keep stock in the warehouse. Their earnings are credited to
 * their storefront wallet and pay out automatically after the return window.
 */
export function storefrontVendorSaleTemplate(args: {
  businessName: string;
  orderRef: string;
  units: number;
  earningsCents?: number;
  /** When the payout is scheduled to release (end of the hold window). */
  payoutOn?: string | null;
}): RenderedEmail {
  const items = `${args.units} item${args.units === 1 ? "" : "s"}`;
  // Client request: keep this simple and point the vendor to the Earnings tab for
  // the exact payout figures rather than quoting an amount/date in the email.
  const payoutLine = `Please check your <strong>Earnings</strong> tab for the payout details.`;
  return {
    subject: `New sale — order ${args.orderRef}`,
    html: shell({
      eyebrow: "  New sale",
      title: "You made a sale 🎉",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">Hi ${escape(args.businessName)}, you have a new order <strong>${escape(args.orderRef)}</strong> for <strong>${items}</strong>.</p>` +
        `<p style="margin:0 0 12px 0;">USA Errands handles picking, packing and shipping from our warehouse — there's nothing you need to do.</p>` +
        `<p style="margin:0 0 12px 0;">${payoutLine}</p>`,
      cta: { label: "View earnings", href: `${cfg.WEB_PUBLIC_URL}/storefront/earnings` },
    }),
    text:
      `You made a sale — order ${args.orderRef} for ${items}.\n\n` +
      `USA Errands handles fulfillment; there's nothing for you to do. ` +
      `Please check your Earnings tab for the payout details.\n` +
      `View earnings: ${cfg.WEB_PUBLIC_URL}/storefront`,
  };
}

/**
 * Buyer account — passwordless sign-in link.
 */
export function buyerLoginTemplate(args: { link: string }): RenderedEmail {
  return {
    subject: "Your USA Errands sign-in link",
    html: shell({
      eyebrow: "  Sign in",
      title: "Sign in to your account",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">Tap the button below to sign in and view your orders or check out faster. This link expires in 30 minutes.</p>` +
        `<p style="margin:16px 0 0 0;color:#9C9892;font-size:13px;">If you didn't request this, you can ignore it.</p>`,
      cta: { label: "Sign in", href: args.link },
    }),
    text:
      `Sign in to your USA Errands account (link expires in 30 minutes):\n${args.link}\n\n` +
      `If you didn't request this, ignore this email.`,
  };
}

/**
 * Storefront buyer — order shipped, tracking details (Migration 0059, Layer 9).
 * Sent automatically once the warehouse buys the label. Shows the tracking
 * number + carrier so the buyer can follow their parcel.
 */
export function storefrontTrackingTemplate(args: {
  reference: string;
  storeName: string;
  trackingNumber: string;
  carrier: string;
  buyerName?: string | null;
  /** When a cart combined several stores into one shipment, all their names. */
  storeNames?: string[];
}): RenderedEmail {
  const hi = args.buyerName ? `Hi ${escape(args.buyerName)},` : "Hi there,";
  const carrier = escape(args.carrier || "our carrier");
  const tracking = escape(args.trackingNumber);
  // One store → "from Store". Several (consolidated cart) → "from A, B and C".
  const names = Array.from(new Set((args.storeNames ?? [args.storeName]).map((n) => n.trim()).filter(Boolean)));
  const storeList =
    names.length <= 1
      ? names[0] ?? args.storeName
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
  const ordersWord = names.length > 1 ? "orders" : "order";
  return {
    subject: `Your ${storeList} ${ordersWord} ${args.reference} ${names.length > 1 ? "have" : "has"} shipped`,
    html: shell({
      eyebrow: "  Order shipped",
      title: "Your order is on its way",
      bodyHtml:
        `<p style="margin:0 0 12px 0;">${hi}</p>` +
        `<p style="margin:0 0 12px 0;">Good news — your ${ordersWord} <strong>${escape(args.reference)}</strong> from <strong>${escape(storeList)}</strong> ${names.length > 1 ? "have" : "has"} shipped.</p>` +
        `<div style="margin:8px 0 16px 0;padding:16px 20px;background:#F1EFE9;border:1px solid #E2DFD7;border-radius:6px;">` +
        `<div style="font-family:'JetBrains Mono',monospace;font-size:11px;letter-spacing:1.4px;text-transform:uppercase;color:#777270;margin-bottom:6px;">Tracking · ${carrier}</div>` +
        `<div style="font-family:'JetBrains Mono',monospace;font-size:18px;font-weight:600;color:#0A0A0A;">${tracking}</div></div>` +
        `<p style="margin:0 0 12px 0;">Track it with ${carrier} using the number above.</p>` +
        `<p style="margin:16px 0 0 0;color:#9C9892;font-size:13px;">— The USA Errands team</p>`,
    }),
    text:
      `${args.buyerName ? `Hi ${args.buyerName},` : "Hi there,"}\n\n` +
      `Your order ${args.reference} from ${args.storeName} has shipped.\n\n` +
      `Carrier: ${args.carrier || "our carrier"}\n` +
      `Tracking number: ${args.trackingNumber}\n\n` +
      `— The USA Errands team`,
  };
}

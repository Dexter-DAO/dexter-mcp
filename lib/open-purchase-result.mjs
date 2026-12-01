// Model-facing completion uses only fields already projected by the API.
import { isKnownSolanaUsdc } from './open-payment-networks.mjs';
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

export function readablePurchaseAmount(value) {
  if (!value || typeof value.amountAtomic !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(value.amountAtomic)) return undefined;
  const knownUsdc = isKnownSolanaUsdc(value.network, value.asset)
    || (value.network === 'eip155:8453' && typeof value.asset === 'string' && value.asset.toLowerCase() === BASE_USDC);
  // Current supported purchases settle in these USDC assets. Unknown asset
  // precision stays unavailable rather than assuming six decimals for it.
  if (!knownUsdc) return undefined;
  if (value.decimals !== undefined && value.decimals !== 6) return undefined;
  const padded = value.amountAtomic.padStart(7, '0');
  const fraction = padded.slice(-6).replace(/0+$/, '');
  return {
    amountAtomic: value.amountAtomic, asset: value.asset, network: value.network,
    decimals: 6, symbol: 'USDC',
    displayAmount: `${padded.slice(0, -6)}${fraction ? `.${fraction}` : ''}`,
  };
}

export function purchaseResultGuidance(result) {
  const delivery = result.delivery;
  const payment = result.payment;
  const deliveryReceived = delivery?.state === 'response_received'
    && delivery.toolError !== true
    && ((delivery.transport === 'mcp' && delivery.toolError === false && delivery.httpStatus == null)
      || (Number.isInteger(delivery.httpStatus) && delivery.httpStatus >= 200 && delivery.httpStatus < 300));
  const resultAvailable = deliveryReceived
    && Object.hasOwn(delivery, 'result') && delivery.result !== undefined;
  const deliveryFailed = delivery?.toolError === true
    || (delivery?.state === 'response_received' && Number(delivery.httpStatus) >= 400)
    || delivery?.state === 'response_unsupported';
  const paymentConfirmed = payment?.confirmed === true && ['confirmed', 'settled'].includes(payment.state);
  const paymentFailed = payment?.state === 'failed_final';
  const paymentNotSent = payment?.state === 'not_sent';
  const paymentRefunded = payment?.state === 'refunded';
  const paymentFinished = paymentConfirmed || paymentFailed || paymentNotSent || paymentRefunded;
  const commitment = ['confirmed', 'finalized'].includes(payment?.commitment) ? payment.commitment : null;
  const amount = readablePurchaseAmount(payment);
  // A Dexter Account whose owner is changing this agent's budget answers
  // raise_pending before any key is opened (dexter-api ccdbebb4): nothing was
  // built, signed or sent, and the same intent works after the short wait.
  const raisePending = result.error === 'account_payment_unavailable' && result.reason === 'raise_pending'
    && result.retryable === true && typeof result.intentId === 'string';
  const outcome = {
    resultAvailable,
    delivery: deliveryReceived ? 'received' : deliveryFailed ? 'failed'
      : delivery?.state === 'not_dispatched' || raisePending ? 'not_started' : 'unknown',
    payment: paymentConfirmed ? 'confirmed' : paymentFailed ? 'failed'
      : paymentRefunded ? 'refunded'
      : paymentNotSent || payment?.state === 'not_built' || raisePending ? 'not_started'
        : ['signed', 'pending', 'settlement_pending', 'crystallized'].includes(payment?.state) ? 'pending' : 'unknown',
    commitment,
    ...(resultAvailable ? { resultPath: 'delivery.result' } : {}),
    ...(amount ? { amount: { ...amount, basis: paymentConfirmed ? 'confirmed_payment' : 'requested_payment' } } : {}),
    ...(typeof result.intentId === 'string' ? { purchaseReference: result.intentId } : {}),
  };
  const status = typeof result.intentId === 'string'
    ? { tool: 'x402_status', arguments: { intentId: result.intentId } } : {};
  const timing = Number.isSafeInteger(result.retryAfterMs) && result.retryAfterMs >= 0 ? { retryAfterMs: result.retryAfterMs } : {};
  let continuation;
  if (raisePending) {
    continuation = {
      action: 'retry_same_intent', arguments: { intentId: result.intentId }, ...timing,
      message: 'The owner is changing this agent\'s budget, so this payment waits and nothing was paid. After retryAfterMs, make the same call again with this same intent (x402_fetch keeps its maxAmountAtomic). Do not start a new check or another payment.',
    };
  } else if (resultAvailable) {
    const observe = !paymentFinished;
    continuation = {
      action: observe ? 'deliver_result_and_observe' : 'deliver_result',
      ...(observe ? status : {}), ...timing,
      message: observe
        ? 'Use delivery.result to finish the requested task now. Check payment status on this same intent while confirmation is pending.'
        : 'Use delivery.result to finish the requested task and report the recorded payment outcome.',
    };
  } else if (result.authorizationRequired === true || result.status === 'authorization_required' || result.consentUrl || ['approval_required', 'authorization_required'].includes(result.error)) {
    continuation = {
      action: 'complete_authorization',
      ...(result.consentUrl ? { url: result.consentUrl } : {}),
      ...(result.retry ? { resume: result.retry } : {}),
      message: typeof result.approvalId === 'string' && result.consentUrl
        // A held Account payment: the same approvalId comes back until the owner
        // decides, so a repeat answer means the owner has not approved it yet.
        ? 'This payment is held for the owner\'s approval and nothing was paid. Give the user the approval link. Once they approve, call x402_fetch again with this same intent; until then the same approvalId comes back.'
        : result.consentUrl
          ? 'Open the permission link for the missing authority, then continue the original task with this same intent.'
          : 'The wallet permission needed for this task is missing. Keep this intent while the connection is restored.',
    };
  } else if (result.status === 'refused' && result.error === 'owner_declined'
    && payment?.fundsMoved === false) {
    // A Dexter Account owner declined this held payment: final, and unpaid.
    continuation = {
      action: 'report_failure',
      message: 'The owner declined this payment and nothing was paid. Tell the user. Do not retry this purchase; a new purchase needs a new check and the owner\'s approval.',
    };
  } else if (result.status === 'refused'
    && (paymentFinished || result.nextAction === 'contact_support')) {
    continuation = {
      action: 'report_failure',
      message: 'Report the refusal reason and recorded money outcome. '
        + (result.nextAction === 'contact_support'
          ? 'Contact Dexter support with this intent ID. '
          : 'Keep this intent ID for diagnosis. ')
        + 'Do not retry this purchase automatically.',
    };
  } else if (deliveryFailed) {
    continuation = {
      action: paymentFinished ? 'report_provider_error' : 'inspect_same_intent',
      ...(!paymentFinished ? status : {}), ...timing,
      message: 'Report the provider error and the recorded payment state. Keep this purchase identity for any status check.',
    };
  } else if (deliveryReceived && paymentFinished) {
    continuation = {
      action: 'unavailable',
      message: 'The provider response was received, but its saved content is unavailable. Report the recorded payment outcome and keep this intent ID for support. Do not repeat this purchase automatically.',
    };
  } else if (result.error === 'new_check_required' || result.status === 'check_expired') {
    continuation = {
      action: 'review_expired_check',
      message: 'This check is no longer executable. Preserve the original task and inspect the existing intent before deciding whether a replacement is appropriate.',
      ...status,
    };
  } else {
    continuation = {
      action: status.tool ? 'inspect_same_intent' : 'unavailable', ...status, ...timing,
      message: status.tool
        ? 'Inspect this same intent for the outcome. Keep the original request while its result is unresolved.'
        : 'The result is incomplete and no purchase status handle is available.',
    };
  }
  return { outcome, continuation };
}

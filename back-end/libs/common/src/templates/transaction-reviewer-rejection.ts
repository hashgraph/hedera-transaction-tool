import { Notification } from '@entities';
import {
  emailBackendHeading,
  emailWarning,
  renderTransactionEmailLayout,
} from '@app/common/templates/layout';
import { buildNetworkBreakdown } from '@app/common/templates/network';

export const generateTransactionReviewerRejectionContent = (...notifications: Notification[]) => {
  if (notifications.length === 0) return "";

  const count = notifications.length;
  const nounPhrase = count === 1 ? 'transaction was' : 'transactions were';
  // Later rejections in the same group are not emailed, so a lone grouped item may be one of many
  const inGroup = notifications.some(n => n.additionalData?.groupId != null);
  const breakdown = buildNetworkBreakdown(notifications);

  const intro = `
${emailBackendHeading(notifications[0].additionalData?.appUrl)}
<p style="margin:0 0 16px;font-size:15px;line-height:26px;color:#444444;">
  ${
    inGroup
      ? '<strong>One or more</strong> transactions were rejected by a reviewer.'
      : `<strong>${count}</strong> ${nounPhrase} rejected by a reviewer.`
  }
</p>
${breakdown ? `<p style="margin:0 0 16px;font-size:14px;line-height:24px;color:#666666;">
  ${breakdown}
</p>` : ''}
<p style="margin:0 0 24px;font-size:15px;line-height:26px;color:#444444;">
  View details in the Hedera Transaction Tool.
</p>`;

  const bodyContent = `
    ${intro}
    ${emailWarning("If this wasn't expected, please contact your administrator.")}
  `;

  return renderTransactionEmailLayout(
    "Transaction Rejected",
    bodyContent
  );
}

import type { Env } from '../types';
import { CAKTO_PAYMENT_PORTAL, DIA_MS } from './billing';
import { emailConfigured, sendEmail } from './email';
import { supabaseRpc, supabaseSelect, supabaseUpdate } from './supabase';

interface Pendente {
  tenant_id: string;
  grace_until: string;
  reminder_day: number;
}

export async function processarCarencia(env: Env): Promise<void> {
  await supabaseRpc(env, 'pause_expired_cakto_accounts', {});
  if (!emailConfigured(env)) return;
  const agora = Date.now();
  let cursor: string | undefined;
  for (;;) {
    const pendentes: Pendente[] = await supabaseSelect<Pendente>(env, 'billing_subscriptions', {
      provider: 'eq.cakto', status: 'eq.overdue', grace_until: `gt.${new Date(agora).toISOString()}`,
      select: 'tenant_id,grace_until,reminder_day',
      ...(cursor ? { tenant_id: `gt.${cursor}` } : {}), order: 'tenant_id', limit: '100',
    });
    for (const sub of pendentes) {
      const dias = Math.ceil((Date.parse(sub.grace_until) - agora) / DIA_MS);
      const dia = 6 - dias;
      if (dia <= sub.reminder_day || dia < 1 || dia > 5) continue;
      const [tenant] = await supabaseSelect<{ contact_email: string | null }>(env, 'tenants', {
        id: `eq.${sub.tenant_id}`, select: 'contact_email', limit: '1',
      });
      const to = tenant?.contact_email;
      if (!to) continue;
      const subject = 'Pagamento pendente da LinkedAPI';
      const text = `Seu pagamento está pendente. Seu acesso será pausado em ${dias} ${dias === 1 ? 'dia' : 'dias'}. Regularize a assinatura na Cakto.`;
      if (await sendEmail(env, {
        to, subject, text: `${text} ${CAKTO_PAYMENT_PORTAL}`,
        html: `<p>${text}</p><a href="${CAKTO_PAYMENT_PORTAL}">Regularizar pagamento</a>`,
        idempotencyKey: `late/${sub.tenant_id}/${Date.parse(sub.grace_until)}/${dia}`,
      })) {
        await supabaseUpdate(env, 'billing_subscriptions', {
          tenant_id: `eq.${sub.tenant_id}`, status: 'eq.overdue', grace_until: `eq.${sub.grace_until}`,
          reminder_day: `lt.${dia}`,
        }, { reminder_day: dia });
      }
    }
    if (pendentes.length < 100) return;
    cursor = pendentes[pendentes.length - 1]!.tenant_id;
  }
}

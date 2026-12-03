// Revisión de alcance y salud del calendario del CRM, solo lecturas.
// Corre automático 1 vez/día (America/Bogota) o bajo demanda con settings.access_check = 'pedido'.
import type { Env } from "./crm.ts";
import { today } from "./leads.ts";
import { setting, setSetting } from "./auto.ts";
import { notifySystem } from "./alerts.ts";
import { callMinutes } from "./agent.ts";

async function get(env: Env, path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${env.CRM_BASE_URL}/api/v1${path}`, { headers: { Authorization: `Bearer ${env.CRM_API_TOKEN}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

export async function accessCheck(env: Env, at = new Date()): Promise<void> {
  const asked = await setting(env, "access_check");
  const manual = asked === "pedido";
  const day = today(at);
  if (!manual) {
    if (!env.CRM_API_TOKEN) return;
    if ((await setting(env, "access_check_day")) === day) return;
    await setSetting(env, "access_check_day", day);
  }
  try {
    const mins = await callMinutes(env);
    const clients = await get(env, "/clients?limit=250");
    const out: any = { at: at.toISOString(), clients_status: clients.status, clients_detail: clients.body?.detail ?? null, clients: [] };
    const known = await setting(env, "crm_client_id");
    const fallbackId = known || env.CRM_CLIENT_ID || "";
    const list: any[] = clients.body?.data ?? (fallbackId ? [{ id: fallbackId, name: "(configurado)" }] : []);
    // Un cliente inventado: si el token está limitado a su cliente, el CRM lo rechaza.
    const other = await get(env, "/clients/00000000-0000-4000-8000-000000000000/conversations?limit=1");
    out.other_client = { status: other.status, detail: other.body?.detail ?? null };
    for (const c of list) {
      const ch = await get(env, `/clients/${c.id}/channels`);
      const conv = await get(env, `/clients/${c.id}/conversations?limit=1`);
      out.clients.push({
        id: c.id, name: c.name, slug: c.slug ?? c.portal_slug ?? null, agency_id: c.agency_id ?? null,
        channels_status: ch.status, channels_detail: ch.status >= 400 ? ch.body?.detail ?? null : null,
        channels: (ch.body?.data ?? []).map((x: any) => ({ type: x.type, label: x.label, connected: x.connected })),
        conversations_status: conv.status, conversations_total: conv.body?.total ?? null,
        conversations_detail: conv.status >= 400 ? conv.body?.detail ?? null : null,
        ...(await calendarCheck(env, c.id, at, mins)),
      });
    }
    await setSetting(env, "access_check_result", JSON.stringify(out));
    if (manual) await setSetting(env, "access_check", "hecho");

    const issues: string[] = [];
    if (clients.status >= 400 && !(clients.status === 403 && out.clients.length > 0)) {
      issues.push(`CRM /clients → ${clients.status}`);
    }
    if (!out.clients.length) issues.push("sin clientes disponibles en el CRM");
    for (const c of out.clients) {
      if (c.availability_status >= 400) issues.push(`disponibilidad (${c.name ?? c.id}) → ${c.availability_status}`);
      else if (c.availability_slots === 0) issues.push(`0 huecos en Google Calendar (${c.name ?? c.id}) para los próximos días`);
      if (c.calendar_status >= 400) issues.push(`calendario (${c.name ?? c.id}) → ${c.calendar_status}`);
    }
    if (issues.length) {
      await notifySystem(env, "calendario", `⚠️ Falló la revisión diaria del calendario: ${issues.join("; ")}`);
    }
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    await setSetting(env, "access_check_result", JSON.stringify({ at: at.toISOString(), error: msg })).catch(() => {});
    if (manual) await setSetting(env, "access_check", "hecho").catch(() => {});
    await notifySystem(env, "calendario", `⚠️ No pude verificar Google Calendar en el CRM: ${msg.slice(0, 140)}`);
  }
}

/** Lo que necesita el Agente Cerrador para agendar: leer huecos libres (appointments.read) y el estado del calendario. */
async function calendarCheck(env: Env, clientId: string, at: Date, mins: number) {
  const from = today(new Date(at.getTime() + 86400_000));
  const to = today(new Date(at.getTime() + 3 * 86400_000));
  const free = await get(env, `/clients/${clientId}/appointments/availability?date_from=${from}&date_to=${to}&duration_minutes=${mins}`);
  const cal = await get(env, `/clients/${clientId}/calendar`);
  return {
    availability_status: free.status, availability_detail: free.status >= 400 ? free.body?.detail ?? null : null,
    availability_slots: (free.body?.days ?? []).reduce((n: number, d: any) => n + (d.slots?.length ?? 0), 0),
    calendar_status: cal.status, calendar_detail: cal.status >= 400 ? cal.body?.detail ?? null : null,
    calendar_members: (cal.body?.members ?? []).map((m: any) => ({ name: m.name ?? m.label ?? null, status: m.status ?? null })),
  };
}

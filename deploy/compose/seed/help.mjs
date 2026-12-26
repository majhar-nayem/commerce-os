// Who helps the shop's customers, how fast they promise to, the answers they give every day, and a
// few people who already asked. Orders come later, from whoever tries the shop.
import { randomUUID } from "node:crypto";
import { api, person, until } from "./api.mjs";

const HOURS = { name: "Shop hours", timezone: "Asia/Dhaka", week: ["sat", "sun", "mon", "tue", "wed", "thu"].map((day) => ({ day, from: "10:00", to: "19:00" })) };
// Minutes of those hours: the first answer, every next one, and the end of it.
const PROMISES = { urgent: [30, 60, 540], high: [60, 120, 1080], normal: [240, 480, 2160], low: [540, 1080, 4320] };

const MACROS = [
  { name: "Where is my order", body_template: "Thank you for writing about order {{order.number}}. I have asked our store room about it and will write again today.", actions: [{ type: "add_tag", tag: "delivery" }] },
  { name: "How to return something", body_template: "You can send back anything unworn within the time shown on your order. Tell me which pieces of order {{order.number}} you want to return, and I will open the return for you.", actions: [{ type: "add_tag", tag: "return" }, { type: "set_status", status: "pending" }] },
  { name: "Washing a jamdani", body_template: "Please wash it by hand in cold water with a mild soap, dry it in the shade and iron it on the reverse side.", actions: [{ type: "add_tag", tag: "care" }] },
];

const ASKED = [
  { email: "tahmina@example.com", subject: "Does the blue saree come with a blouse piece?", body: "I want to give it as a present and would like to know before I order. Thank you!", priority: "normal", tags: ["product"] },
  { email: "arif@example.com", subject: "My parcel should be here by now", body: "I ordered last week and nobody has called me yet. I need it for a wedding on Friday.", priority: "high", tags: ["delivery"] },
  { email: "shirin@example.com", subject: "Can you deliver to Sylhet?", body: "And how long does it take?", priority: "low", tags: ["delivery"] },
];

export async function help(merchant_id) {
  const salma = await person("salma", "support_agent", merchant_id);
  await person("imran", "order_manager", merchant_id);

  const settings = await until("support to know the merchant", async () => (await api(`/v1/support/settings?merchant_id=${merchant_id}`)).body);
  const post = async (path, body) => (await api(path, { method: "POST", body: { merchant_id, ...body } })).body;
  const hours = settings.business_hours[0] ?? (await post("/v1/support/business-hours", HOURS));
  if (settings.sla_policies.length === 0) {
    const targets = Object.entries(PROMISES).flatMap(([priority, [first_response_minutes, next_response_minutes, resolution_minutes]]) =>
      ["web_form", "phone", "email"].map((channel) => ({ priority, channel, first_response_minutes, next_response_minutes, resolution_minutes })));
    await post("/v1/support/sla-policies", { name: "What we promise", business_hours_id: hours.id, targets });
  }
  if (settings.teams.length === 0) {
    await until("support to know the agent", () => api("/v1/support/team-members", { method: "PUT", body: { merchant_id, team: "front-desk", user_id: salma } }));
  }
  for (const m of MACROS) {
    if (!settings.macros.some((x) => x.name === m.name)) await post("/v1/support/macros", m);
  }
  const { items } = (await api(`/v1/merchants/${merchant_id}/tickets`)).body;
  for (const t of ASKED) {
    if (!items.some((x) => x.subject === t.subject)) {
      await api(`/v1/merchants/${merchant_id}/tickets`, { method: "POST", body: t, headers: { "idempotency-key": randomUUID() } });
    }
  }
  console.log(`help: an agent, an order manager, ${MACROS.length} macros and ${ASKED.length} tickets`);
}

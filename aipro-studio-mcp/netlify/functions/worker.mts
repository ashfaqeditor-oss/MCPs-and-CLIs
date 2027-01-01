import type { Config } from "@netlify/functions";
import { readTicket, runJob } from "../../src/worker.ts";

/** Makes things in the background, for up to 15 minutes. Only this site can create the tickets it accepts. */
export default async (request: Request): Promise<void> => {
  const ticket = await readTicket(await request.text());
  if (ticket) await runJob(ticket);
};

export const config: Config = { path: "/internal/run", background: true };

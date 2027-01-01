import type { Client } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach } from "vitest";
import type { FakeGoogle } from "./google.ts";
import { type Answer, call, connect, setUp } from "./sign-in.ts";
import { Site } from "./site.ts";

export interface Chat {
  site: Site;
  client: Client;
  google: FakeGoogle;
  /** The newest request Google received for a generation. */
  lastAsked(): any;
  /** Calls a tool and waits for what it makes. */
  make(tool: string, args: Record<string, unknown>): Promise<Answer>;
}

/** Starts a site with one connected chat app for the tests in a file. */
export function openChat(): Chat {
  const site = new Site();
  const chat: Chat = {
    site,
    client: undefined as unknown as Client,
    google: site.google,
    lastAsked: () => site.google.asked().at(-1),
    async make(tool, args) {
      const first = await call(chat.client, tool, args);
      return first.data?.item ? call(chat.client, "get_generation", { id: first.data.item.id }) : first;
    },
  };
  beforeAll(async () => {
    await site.start();
    await setUp();
    chat.client = await connect(site);
  });
  afterAll(() => site.stop());
  beforeEach(() => {
    site.google.next = [];
    site.google.polls = 0;
    site.google.background = true;
  });
  return chat;
}

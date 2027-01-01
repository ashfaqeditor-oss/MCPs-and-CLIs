import { z } from "zod";
import { describeError, explain } from "../errors.ts";
import { tokensFrom } from "../google/account.ts";
import { findRefusal } from "../google/gemini.ts";
import { listItems } from "../library.ts";
import type { Session } from "../session.ts";
import { addTool, type Toolbox, words } from "./common.ts";

export function addAccountTool(toolbox: Toolbox, { client, email }: Session): void {
  const { caller } = toolbox;

  addTool(toolbox, "account", {
    title: "Show this connection",
    description: "Shows which Google account is connected, whether its sign-in works, how much is in the library, and where to check spending. Free to use.",
    readOnly: true,
    input: z.object({}),
    async run() {
      const check = findRefusal(tokensFrom(caller.refreshToken)).then((refusal) => (refusal ? explain(refusal) : "works"), (error) => explain(describeError(error)));
      const [{ total }, signIn] = await Promise.all([listItems(caller.uid, { limit: 1 }), check]);
      return words(
        [
          `Google account: ${email}`,
          `Google sign-in: ${signIn}`,
          `Connected from: ${client}`,
          `Library: ${total} ${total === 1 ? "item" : "items"}`,
          "",
          "Google charges what is made here to the Google Cloud project that this site was set up with. Spending, limits and billing are in Google AI Studio: https://aistudio.google.com/spend",
          "Google AI Pro includes $10 a month for this. Claim it in Google AI Studio with “Claim monthly credits”, for the same project.",
          "The credits inside the Flow app are separate. Google offers no way to use them outside Flow.",
          "To end the access, disconnect this connector, or remove the app at https://myaccount.google.com/connections",
        ].join("\n"),
      );
    },
  });
}

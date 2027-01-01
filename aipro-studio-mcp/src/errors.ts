/** An error whose message is written for the person using the tools. */
export class UserError extends Error {
  readonly hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "UserError";
    this.hint = hint;
  }
}

/** A problem and its advice as one readable text. */
export const explain = ({ message, hint }: { message: string; hint?: string }): string =>
  hint ? `${/[.!?”"]$/.test(message) ? message : `${message}.`} ${hint}` : message;

export function describeError(error: unknown): { message: string; hint?: string } {
  if (error instanceof UserError) return { message: error.message, hint: error.hint };
  console.error("Unexpected error:", error);
  return { message: "Something went wrong on the server.", hint: "Try again. If it keeps failing, check the function logs in Netlify." };
}

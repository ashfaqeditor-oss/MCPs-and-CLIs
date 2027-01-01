import { handleOAuth } from "../oauth.ts";
import { problemPage } from "../pages.ts";
import { finishConnect, showConnect, startConnect } from "./connect.ts";
import { finishSetup, showSetup, startSetup } from "./setup.ts";
import { forgetTrip, returnFromGoogle } from "./trip.ts";

/** Every address that has to do with signing in. */
export async function handleSignIn(request: Request): Promise<Response> {
  const url = new URL(request.url);
  switch (`${request.method} ${url.pathname}`) {
    case "GET /setup":
      return showSetup(url);
    case "POST /setup":
      return startSetup(request, url);
    case "GET /oauth/authorize":
      return showConnect(request, url);
    case "POST /oauth/authorize":
      return startConnect(request, url);
    case "GET /google/callback":
      return comeBack(request, url);
    default:
      return handleOAuth(request);
  }
}

async function comeBack(request: Request, url: URL): Promise<Response> {
  const trip = await returnFromGoogle(request, url);
  if (!trip) return problemPage("This sign-in didn't start here.", "Start again from your chat app or your setup link, and stay in the same browser.");
  const { errand, wide, result } = trip;
  const response = errand.for === "setup" ? await finishSetup(url, errand, wide, result) : await finishConnect(url, errand.wanted, result);
  response.headers.append("Set-Cookie", forgetTrip());
  return response;
}

import { createContext, type RouterContextProvider } from "react-router";
import { requestAfterAnswer } from "./recent-verification.server";

/**
 * The headers of an answer that turned two-factor on, held for the rest of
 * the same request. Set only by the server's own action after the code was
 * accepted, never from what the browser sent.
 */
const activationAnswer = createContext<Headers | null>(null);

/**
 * Hold the answer of an accepted activation so the loader of the
 * same request can draw the completion face. A page send without JavaScript
 * runs the action and then the loader in ONE request, and that loader still
 * sees the cookies the browser sent: the session the activation replaced is
 * gone, so without this the loader sends the person to the sign-in face, and
 * the answer's new session cookie with them, before the show-once codes are
 * seen. A send from script asks for the action alone and skips the loader
 * after it (`shouldRevalidate`), so nothing reads the held answer.
 */
export function holdCandidateActivationAnswer(
  context: Readonly<RouterContextProvider>,
  answer: Headers,
): void {
  context.set(activationAnswer, answer);
}

/**
 * The request the loader reads the person with after this request's action
 * turned two-factor on (the same request with the answer's cookies laid over
 * the sent ones), or null when no activation was accepted in this request.
 */
export function candidateActivationRequest(
  request: Request,
  context: Readonly<RouterContextProvider>,
): Request | null {
  const answer = context.get(activationAnswer);
  return answer === null ? null : requestAfterAnswer(request, answer);
}

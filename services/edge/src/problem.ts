import type { FastifyReply } from "fastify";

/** An answer other than success, as an RFC 9457 problem document. */
export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    options: { cause?: unknown } = {},
  ) {
    super(detail, options);
    this.name = "Problem";
  }
}

const TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  413: "Content Too Large",
  429: "Too Many Requests",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

export function sendProblem(reply: FastifyReply, p: Problem): FastifyReply {
  if (p.status === 503) {
    void reply.header("Retry-After", "1");
  }
  if (p.status === 429) {
    void reply.header("Retry-After", "60");
  }
  return reply
    .code(p.status)
    .header("Cache-Control", "no-store")
    .type("application/problem+json")
    .send({ type: `https://commerceos.dev/problems/${p.code}`, title: TITLES[p.status] ?? "Internal Server Error", status: p.status, code: p.code, detail: p.message });
}

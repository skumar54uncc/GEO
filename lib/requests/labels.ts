/** Words for the Requests page. Kept free of server imports so the page can use it. */
export const REQUEST_STATUS_LABEL: Record<string, string> = {
  received: "Received",
  rejected: "Rejected",
  estimated: "Estimated",
  awaiting_approval: "Waiting for you",
  approved: "Approved, waiting for the worker",
  declined: "Declined",
  running: "Running",
  done: "Done",
  failed: "Failed",
};

export function requestStatusLabel(status: string, scanStatus: string | null): string {
  if (status === "running" && scanStatus === "paused") return "Paused by the stop-loss";
  if (status === "running" && (scanStatus === "complete" || scanStatus === "partial")) return "Scoring answers";
  return REQUEST_STATUS_LABEL[status] ?? status;
}

export const usdOrUnknown = (n: number | null | undefined) => (n === null || n === undefined ? "unknown" : `$${n.toFixed(2)}`);
export const capLeft = (n: number | null) => (n === null ? "no cap set" : `$${n.toFixed(2)}`);

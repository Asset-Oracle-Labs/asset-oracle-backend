import type { ErrorRequestHandler } from "express";
import { NETWORK } from "../config/network.js";

export const errorHandler: ErrorRequestHandler = (
  error,
  _req,
  res,
  _next,
) => {
  // Errors written for the user (PublicError: passkey checks and the like) keep their message and code.
  const exposed = typeof error === "object" && error !== null && (error as { expose?: unknown }).expose === true
    && typeof (error as { status?: unknown }).status === "number" && (error as { status: number }).status >= 400 && (error as { status: number }).status < 500;
  if (exposed) {
    if (res.headersSent) return;
    const code = (error as { code?: unknown }).code;
    res.status((error as { status: number }).status).json({
      error: error instanceof Error ? error.message : "Request could not be completed",
      ...(typeof code === "string" ? { code } : {}),
    });
    return;
  }

  console.error("API request failed:", error);

  if (res.headersSent) {
    return;
  }

  const message = error instanceof Error ? error.message : "";
  const name = error instanceof Error ? error.name : "";
  const receiptUnavailable =
    /TransactionReceiptNotFoundError|TransactionNotFoundError/.test(name) ||
    /transaction receipt.*could not be found|transaction.*could not be found|could not be found.*transaction/i.test(message);

  // A missing transaction from the configured RPC is an upstream verification
  // failure, not an application crash. Never mark the refund verified here.
  if (receiptUnavailable) {
    res.status(502).json({
      error: `The configured ${NETWORK.label} RPC could not find this transaction or its receipt yet. Nothing was recorded as verified. Check the transaction on the explorer and retry once it is confirmed.`,
      code: "REFUND_TRANSACTION_NOT_FOUND",
    });
    return;
  }

  const statusCode =
    typeof error?.status === "number" &&
    error.status >= 400 &&
    error.status < 600
      ? error.status
      : 500;

  res.status(statusCode).json({
    error:
      statusCode === 500
        ? "Internal server error"
        : "Request could not be completed",
  });
};
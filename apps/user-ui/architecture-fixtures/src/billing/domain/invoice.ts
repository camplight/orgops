import type { Result } from "../../shared/domain/result";
import { roundAmount } from "./rounding";

export type Invoice = { readonly total: number };

export const invoiceTotal = (invoice: Invoice): Result<number, string> => ({ success: true, data: roundAmount(invoice.total) });

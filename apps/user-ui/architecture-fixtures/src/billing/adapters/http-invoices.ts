import { apiFetch } from "../../api";

export const httpInvoices = { list: () => apiFetch("/api/invoices") };

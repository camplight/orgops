import { apiFetch } from "../../api";

export const load = () => apiFetch("/api/invoices");

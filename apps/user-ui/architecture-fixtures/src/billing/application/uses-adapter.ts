import { httpInvoices } from "../adapters/http-invoices";

export const listInvoices = () => httpInvoices.list();

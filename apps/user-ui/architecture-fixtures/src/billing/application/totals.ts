import { invoiceTotal, type Invoice } from "../domain/invoice";

export const totalOf = (invoice: Invoice) => invoiceTotal(invoice);

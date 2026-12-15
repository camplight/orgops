import type { Invoice } from "../../billing/domain/invoice";

export type Shipment = { readonly invoice: Invoice };

export const here = () => window.location.href;

export const title = () => document.title;

export const load = () => fetch("/api/invoices");

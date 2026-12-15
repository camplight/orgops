import { http, HttpResponse } from "msw";
import { type BackendStore, errorResponse } from "./store";

export const fileHandlers = (store: BackendStore) => [
  http.post("/api/files", async ({ request }) => {
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) return errorResponse(400, "file is required");
    const id = store.nextId("file");
    store.update((state) => ({
      ...state,
      files: [
        ...state.files,
        { id, originalName: file.name, mime: file.type || "application/octet-stream", size: file.size },
      ],
    }));
    return HttpResponse.json({ id }, { status: 201 });
  }),

  http.get("/api/files/:id/meta", ({ params }) => {
    const file = store.read().files.find((candidate) => candidate.id === params.id);
    if (!file) return errorResponse(404, "Not found");
    return HttpResponse.json({
      id: file.id,
      original_name: file.originalName,
      mime: file.mime,
      size: file.size,
    });
  }),

  http.get("/api/files/:id", ({ params }) => {
    const file = store.read().files.find((candidate) => candidate.id === params.id);
    if (!file) return errorResponse(404, "Not found");
    return new HttpResponse(new Uint8Array(file.size), { headers: { "content-type": file.mime } });
  }),

  http.post("/api/secrets", () => HttpResponse.json({ ok: true })),
];

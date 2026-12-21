import { pathToFileURL } from "node:url";

import {
  TRELLO_CLI_RUNTIME,
  buildCustomFieldPayload,
  extractTrelloId,
  formatCustomFieldValues,
  parseFlags,
  resolveCustomFieldDefinition,
  resolveListFromArray,
  trelloRequest,
  type FetchLike,
  type TrelloCustomFieldDefinition,
  type TrelloCustomFieldItem,
  type TrelloListSummary,
} from "./_lib";

type TrelloMember = {
  id: string;
  username: string;
  fullName: string;
  url?: string;
};

type TrelloBoard = {
  id: string;
  shortLink: string;
  name: string;
  desc?: string;
  url: string;
  closed: boolean;
};

type TrelloLabel = {
  id: string;
  name: string;
  color?: string | null;
};

type TrelloCard = {
  id: string;
  shortLink: string;
  idBoard: string;
  idList: string;
  name: string;
  desc?: string;
  url: string;
  shortUrl?: string;
  closed: boolean;
  due?: string | null;
  dueComplete?: boolean;
  dateLastActivity?: string;
  pos?: number;
  idLabels?: string[];
  labels?: TrelloLabel[];
  idMembers?: string[];
  members?: TrelloMember[];
  customFieldItems?: TrelloCustomFieldItem[];
  checklists?: Array<{
    id: string;
    name: string;
    checkItems?: Array<{ id: string; name: string; state: string }>;
  }>;
  attachments?: Array<{
    id: string;
    name: string;
    url: string;
    mimeType?: string;
    date?: string;
  }>;
  actions?: Array<{
    id: string;
    type: string;
    date: string;
    memberCreator?: { username?: string; fullName?: string };
    data?: { text?: string };
  }>;
};

export type RunCliOptions = {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
};

function parseBoolFlag(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes") return true;
  if (lower === "false" || lower === "0" || lower === "no") return false;
  throw new Error(
    `Invalid boolean value for --${name}: "${raw}" (expected true or false)`,
  );
}

export async function runTrelloCli(
  argv: string[],
  options: RunCliOptions = {},
): Promise<Record<string, unknown>> {
  const { positional, flags, multiFlags } = parseFlags(argv);
  const [cmd, arg1, arg2] = positional;
  const reqOpts = { env: options.env, fetchImpl: options.fetchImpl };

  if (flags.version === "true" || cmd === "version") {
    return {
      ok: true,
      runtime: TRELLO_CLI_RUNTIME,
      nodeVersion: process.version,
    };
  }

  if (!cmd || cmd === "help" || flags.help === "true") {
    return {
      ok: true,
      runtime: TRELLO_CLI_RUNTIME,
      usage: [
        "me",
        "boards [--filter open|all|closed]",
        "board <boardIdOrUrl>",
        "lists <boardIdOrUrl> [--filter open|all|closed]",
        "cards <boardIdOrUrl> [--list <listIdOrName>] [--filter open|all|closed] [--search <text>] [--custom-fields]",
        "card <cardIdOrUrl> [--comments-limit 10]",
        "search <query> [--board <boardIdOrUrl>] [--limit 20]",
        "create-card --board <boardIdOrUrl> --list <listIdOrName> --name <title> [--desc <text>] [--due <iso>] [--pos top|bottom] [--labels id1,id2] [--members id1,id2]",
        "update-card <cardIdOrUrl> [--name <title>] [--desc <text>] [--list <listIdOrName>] [--board <boardIdOrUrl>] [--due <iso|null>] [--due-complete true|false] [--closed true|false] [--pos top|bottom]",
        "move-card <cardIdOrUrl> --list <listIdOrName> [--board <boardIdOrUrl>] [--pos top|bottom]",
        "comment <cardIdOrUrl> --text <text>",
        "set-custom-field <cardIdOrUrl> --field <fieldIdOrName> (--value <val> | --clear)",
        'add-checklist <cardIdOrUrl> --name <title> [--items "Item 1,Item 2"]',
        "add-attachment <cardIdOrUrl> --url <url> [--name <name>]",
        "raw <METHOD> <path> [--query k=v]... [--body '<json>']",
      ],
    };
  }

  if (cmd === "me") {
    const member = await trelloRequest<TrelloMember>("/members/me", {
      ...reqOpts,
      query: { fields: "id,username,fullName,url" },
    });
    return { ok: true, member };
  }

  if (cmd === "boards") {
    const filter = flags.filter || "open";
    const boards = await trelloRequest<TrelloBoard[]>("/members/me/boards", {
      ...reqOpts,
      query: { filter, fields: "id,shortLink,name,url,closed" },
    });
    return { ok: true, count: boards.length, boards };
  }

  if (cmd === "board") {
    if (!arg1) throw new Error("Missing <boardIdOrUrl> for board");
    const boardId = extractTrelloId(arg1, "board");
    const [board, lists, labels, members, customFields] = await Promise.all([
      trelloRequest<TrelloBoard>(`/boards/${boardId}`, {
        ...reqOpts,
        query: { fields: "id,shortLink,name,desc,url,closed" },
      }),
      trelloRequest<TrelloListSummary[]>(`/boards/${boardId}/lists`, {
        ...reqOpts,
        query: { filter: "open", fields: "id,name,closed,pos" },
      }),
      trelloRequest<TrelloLabel[]>(`/boards/${boardId}/labels`, {
        ...reqOpts,
        query: { fields: "id,name,color", limit: 100 },
      }),
      trelloRequest<TrelloMember[]>(`/boards/${boardId}/members`, {
        ...reqOpts,
        query: { fields: "id,username,fullName" },
      }),
      trelloRequest<TrelloCustomFieldDefinition[]>(
        `/boards/${boardId}/customFields`,
        reqOpts,
      ),
    ]);

    return {
      ok: true,
      board,
      lists,
      labels: labels.filter((l) => l.name || l.color),
      members,
      customFields: customFields.map((cf) => ({
        id: cf.id,
        name: cf.name,
        type: cf.type,
        ...(cf.options
          ? {
              options: cf.options.map((o) => ({
                id: o.id,
                text: o.value?.text ?? "",
                color: o.color,
              })),
            }
          : {}),
      })),
    };
  }

  if (cmd === "lists") {
    if (!arg1) throw new Error("Missing <boardIdOrUrl> for lists");
    const boardId = extractTrelloId(arg1, "board");
    const filter = flags.filter || "open";
    const lists = await trelloRequest<TrelloListSummary[]>(
      `/boards/${boardId}/lists`,
      {
        ...reqOpts,
        query: { filter, fields: "id,name,closed,pos" },
      },
    );
    return { ok: true, boardId, count: lists.length, lists };
  }

  if (cmd === "cards") {
    if (!arg1) throw new Error("Missing <boardIdOrUrl> for cards");
    const boardId = extractTrelloId(arg1, "board");
    const filter = flags.filter || "open";
    const includeCustomFields = flags["custom-fields"] === "true";

    const [lists, customFields] = await Promise.all([
      trelloRequest<TrelloListSummary[]>(`/boards/${boardId}/lists`, {
        ...reqOpts,
        query: { filter: "all", fields: "id,name,closed,pos" },
      }),
      includeCustomFields
        ? trelloRequest<TrelloCustomFieldDefinition[]>(
            `/boards/${boardId}/customFields`,
            reqOpts,
          )
        : Promise.resolve([] as TrelloCustomFieldDefinition[]),
    ]);

    const listById = new Map(lists.map((l) => [l.id, l.name]));
    let targetList: TrelloListSummary | undefined;
    if (flags.list) {
      targetList = resolveListFromArray(lists, flags.list);
    }

    const endpoint = targetList
      ? `/lists/${targetList.id}/cards/${filter}`
      : `/boards/${boardId}/cards/${filter}`;

    const rawCards = await trelloRequest<TrelloCard[]>(endpoint, {
      ...reqOpts,
      query: {
        fields:
          "id,shortLink,idBoard,idList,name,desc,url,shortUrl,closed,due,dueComplete,dateLastActivity,labels,idMembers",
        ...(includeCustomFields ? { customFieldItems: "true" } : {}),
      },
    });

    const search = flags.search?.trim().toLowerCase();
    const filtered = search
      ? rawCards.filter(
          (c) =>
            c.name.toLowerCase().includes(search) ||
            (c.desc ?? "").toLowerCase().includes(search),
        )
      : rawCards;

    const cards = filtered.map((c) => ({
      id: c.id,
      shortLink: c.shortLink,
      name: c.name,
      listId: c.idList,
      listName: listById.get(c.idList) ?? c.idList,
      closed: c.closed,
      due: c.due ?? null,
      dueComplete: Boolean(c.dueComplete),
      url: c.shortUrl || c.url,
      labels: (c.labels ?? []).map((l) => l.name || l.color || l.id),
      ...(includeCustomFields
        ? { customFields: formatCustomFieldValues(c.customFieldItems, customFields) }
        : {}),
    }));

    return {
      ok: true,
      boardId,
      ...(targetList ? { list: { id: targetList.id, name: targetList.name } } : {}),
      count: cards.length,
      cards,
    };
  }

  if (cmd === "card") {
    if (!arg1) throw new Error("Missing <cardIdOrUrl> for card");
    const cardId = extractTrelloId(arg1, "card");
    const rawLimit = flags["comments-limit"];
    const parsedLimit = rawLimit === undefined ? 10 : Number(rawLimit);
    const commentsLimit = Number.isFinite(parsedLimit)
      ? Math.max(0, Math.min(50, Math.floor(parsedLimit)))
      : 10;

    const card = await trelloRequest<TrelloCard>(`/cards/${cardId}`, {
      ...reqOpts,
      query: {
        fields:
          "id,shortLink,idBoard,idList,name,desc,url,shortUrl,closed,due,dueComplete,dateLastActivity,labels",
        customFieldItems: "true",
        members: "true",
        member_fields: "id,username,fullName",
        checklists: "all",
        attachments: "true",
        attachment_fields: "id,name,url,mimeType,date",
        ...(commentsLimit > 0
          ? { actions: "commentCard", actions_limit: commentsLimit }
          : {}),
      },
    });

    const [lists, customFieldDefs] = await Promise.all([
      trelloRequest<TrelloListSummary[]>(`/boards/${card.idBoard}/lists`, {
        ...reqOpts,
        query: { filter: "all", fields: "id,name,closed" },
      }),
      trelloRequest<TrelloCustomFieldDefinition[]>(
        `/boards/${card.idBoard}/customFields`,
        reqOpts,
      ),
    ]);

    const listName = lists.find((l) => l.id === card.idList)?.name ?? card.idList;

    return {
      ok: true,
      card: {
        id: card.id,
        shortLink: card.shortLink,
        boardId: card.idBoard,
        listId: card.idList,
        listName,
        name: card.name,
        desc: card.desc ?? "",
        closed: card.closed,
        due: card.due ?? null,
        dueComplete: Boolean(card.dueComplete),
        dateLastActivity: card.dateLastActivity ?? null,
        url: card.shortUrl || card.url,
        labels: (card.labels ?? []).map((l) => ({
          id: l.id,
          name: l.name,
          color: l.color,
        })),
        members: card.members ?? [],
        customFields: formatCustomFieldValues(card.customFieldItems, customFieldDefs),
        checklists: (card.checklists ?? []).map((cl) => ({
          id: cl.id,
          name: cl.name,
          items: (cl.checkItems ?? []).map((it) => ({
            id: it.id,
            name: it.name,
            complete: it.state === "complete",
          })),
        })),
        attachments: card.attachments ?? [],
        comments: (card.actions ?? []).map((a) => ({
          id: a.id,
          date: a.date,
          author: a.memberCreator?.username || a.memberCreator?.fullName || "unknown",
          text: a.data?.text ?? "",
        })),
      },
    };
  }

  if (cmd === "search") {
    if (!arg1) throw new Error("Missing <query> for search");
    const limit = Math.max(1, Math.min(100, Number(flags.limit) || 20));
    let idBoards = "mine";
    if (flags.board) {
      const boardShortOrId = extractTrelloId(flags.board, "board");
      const board = await trelloRequest<TrelloBoard>(`/boards/${boardShortOrId}`, {
        ...reqOpts,
        query: { fields: "id" },
      });
      idBoards = board.id;
    }

    const result = await trelloRequest<{
      cards?: TrelloCard[];
      boards?: TrelloBoard[];
    }>("/search", {
      ...reqOpts,
      query: {
        query: arg1,
        idBoards,
        modelTypes: "cards,boards",
        cards_limit: limit,
        card_fields: "id,shortLink,idBoard,idList,name,url,shortUrl,closed,due",
        card_list: "true",
        boards_limit: 10,
        board_fields: "id,shortLink,name,url,closed",
      },
    });

    return {
      ok: true,
      query: arg1,
      cards: result.cards ?? [],
      boards: result.boards ?? [],
    };
  }

  if (cmd === "create-card") {
    const boardInput = flags.board;
    const listInput = flags.list;
    const name = flags.name?.trim();
    if (!listInput) throw new Error("Missing --list <listIdOrName> for create-card");
    if (!name) throw new Error("Missing --name <title> for create-card");

    let idList = listInput;
    if (boardInput) {
      const boardId = extractTrelloId(boardInput, "board");
      const lists = await trelloRequest<TrelloListSummary[]>(
        `/boards/${boardId}/lists`,
        {
          ...reqOpts,
          query: { filter: "all", fields: "id,name,closed" },
        },
      );
      idList = resolveListFromArray(lists, listInput).id;
    }

    const created = await trelloRequest<TrelloCard>("/cards", {
      ...reqOpts,
      method: "POST",
      query: {
        idList,
        name,
        ...(flags.desc !== undefined ? { desc: flags.desc } : {}),
        ...(flags.due !== undefined ? { due: flags.due } : {}),
        ...(flags.pos !== undefined ? { pos: flags.pos } : {}),
        ...(flags.labels !== undefined ? { idLabels: flags.labels } : {}),
        ...(flags.members !== undefined ? { idMembers: flags.members } : {}),
      },
    });

    return {
      ok: true,
      card: {
        id: created.id,
        shortLink: created.shortLink,
        boardId: created.idBoard,
        listId: created.idList,
        name: created.name,
        url: created.shortUrl || created.url,
      },
    };
  }

  if (cmd === "update-card" || cmd === "move-card") {
    if (!arg1) throw new Error(`Missing <cardIdOrUrl> for ${cmd}`);
    const cardId = extractTrelloId(arg1, "card");

    if (cmd === "move-card" && !flags.list) {
      throw new Error("Missing --list <listIdOrName> for move-card");
    }

    const query: Record<string, string | boolean | undefined> = {};
    if (flags.name !== undefined) query.name = flags.name;
    if (flags.desc !== undefined) query.desc = flags.desc;
    if (flags.pos !== undefined) query.pos = flags.pos;
    if (flags.due !== undefined) query.due = flags.due === "null" ? "" : flags.due;
    const dueComplete = parseBoolFlag(flags["due-complete"], "due-complete");
    if (dueComplete !== undefined) query.dueComplete = dueComplete;
    const closed = parseBoolFlag(flags.closed, "closed");
    if (closed !== undefined) query.closed = closed;

    if (flags.board) {
      const targetBoardId = extractTrelloId(flags.board, "board");
      const board = await trelloRequest<TrelloBoard>(`/boards/${targetBoardId}`, {
        ...reqOpts,
        query: { fields: "id" },
      });
      query.idBoard = board.id;
    }

    if (flags.list) {
      let boardIdForList = query.idBoard as string | undefined;
      if (!boardIdForList) {
        const current = await trelloRequest<TrelloCard>(`/cards/${cardId}`, {
          ...reqOpts,
          query: { fields: "idBoard" },
        });
        boardIdForList = current.idBoard;
      }
      const lists = await trelloRequest<TrelloListSummary[]>(
        `/boards/${boardIdForList}/lists`,
        {
          ...reqOpts,
          query: { filter: "all", fields: "id,name,closed" },
        },
      );
      query.idList = resolveListFromArray(lists, flags.list).id;
    }

    if (Object.keys(query).length === 0) {
      throw new Error("No update fields specified for update-card.");
    }

    const updated = await trelloRequest<TrelloCard>(`/cards/${cardId}`, {
      ...reqOpts,
      method: "PUT",
      query,
    });

    return {
      ok: true,
      card: {
        id: updated.id,
        shortLink: updated.shortLink,
        boardId: updated.idBoard,
        listId: updated.idList,
        name: updated.name,
        closed: updated.closed,
        due: updated.due ?? null,
        url: updated.shortUrl || updated.url,
      },
    };
  }

  if (cmd === "comment") {
    if (!arg1) throw new Error("Missing <cardIdOrUrl> for comment");
    const text = flags.text?.trim();
    if (!text) throw new Error("Missing --text <text> for comment");
    const cardId = extractTrelloId(arg1, "card");

    const action = await trelloRequest<{
      id: string;
      date: string;
      data?: { text?: string };
    }>(`/cards/${cardId}/actions/comments`, {
      ...reqOpts,
      method: "POST",
      query: { text },
    });

    return {
      ok: true,
      cardId,
      comment: { id: action.id, date: action.date, text: action.data?.text ?? text },
    };
  }

  if (cmd === "set-custom-field") {
    if (!arg1) throw new Error("Missing <cardIdOrUrl> for set-custom-field");
    const fieldArg = flags.field;
    if (!fieldArg) {
      throw new Error("Missing --field <fieldIdOrName> for set-custom-field");
    }
    const clear = flags.clear === "true";
    const cardId = extractTrelloId(arg1, "card");

    const card = await trelloRequest<TrelloCard>(`/cards/${cardId}`, {
      ...reqOpts,
      query: { fields: "id,idBoard,name" },
    });
    const defs = await trelloRequest<TrelloCustomFieldDefinition[]>(
      `/boards/${card.idBoard}/customFields`,
      reqOpts,
    );
    const def = resolveCustomFieldDefinition(defs, fieldArg);
    const payload = buildCustomFieldPayload(def, flags.value, clear);

    const updated = await trelloRequest<TrelloCustomFieldItem>(
      `/cards/${card.id}/customField/${def.id}/item`,
      {
        ...reqOpts,
        method: "PUT",
        body: payload,
      },
    );

    return {
      ok: true,
      cardId: card.id,
      cardName: card.name,
      field: { id: def.id, name: def.name, type: def.type },
      resolved: formatCustomFieldValues([updated], defs)[0] ?? null,
    };
  }

  if (cmd === "add-checklist") {
    if (!arg1) throw new Error("Missing <cardIdOrUrl> for add-checklist");
    const name = flags.name?.trim();
    if (!name) throw new Error("Missing --name <title> for add-checklist");
    const cardId = extractTrelloId(arg1, "card");

    const checklist = await trelloRequest<{ id: string; name: string }>(
      `/cards/${cardId}/checklists`,
      {
        ...reqOpts,
        method: "POST",
        query: { name },
      },
    );

    const addedItems: Array<{ id: string; name: string }> = [];
    if (flags.items) {
      const items = flags.items
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const itemName of items) {
        const created = await trelloRequest<{ id: string; name: string }>(
          `/checklists/${checklist.id}/checkItems`,
          {
            ...reqOpts,
            method: "POST",
            query: { name: itemName },
          },
        );
        addedItems.push({ id: created.id, name: created.name });
      }
    }

    return { ok: true, cardId, checklist, items: addedItems };
  }

  if (cmd === "add-attachment") {
    if (!arg1) throw new Error("Missing <cardIdOrUrl> for add-attachment");
    const url = flags.url?.trim();
    if (!url) throw new Error("Missing --url <url> for add-attachment");
    const cardId = extractTrelloId(arg1, "card");

    const attachment = await trelloRequest<{ id: string; name: string; url: string }>(
      `/cards/${cardId}/attachments`,
      {
        ...reqOpts,
        method: "POST",
        query: {
          url,
          ...(flags.name ? { name: flags.name } : {}),
        },
      },
    );

    return { ok: true, cardId, attachment };
  }

  if (cmd === "raw") {
    if (!arg1 || !arg2) {
      throw new Error(
        "Usage: raw <METHOD> <path> [--query k=v]... [--body '<json>']",
      );
    }
    const method = arg1.toUpperCase();
    if (!["GET", "POST", "PUT", "DELETE"].includes(method)) {
      throw new Error(`Unsupported HTTP method for raw: ${method}`);
    }
    const query: Record<string, string> = {};
    for (const pair of multiFlags.query ?? []) {
      const idx = pair.indexOf("=");
      if (idx <= 0) {
        throw new Error(`Invalid --query format "${pair}" (expected key=value)`);
      }
      query[pair.slice(0, idx)] = pair.slice(idx + 1);
    }
    let body: unknown;
    if (flags.body !== undefined) {
      try {
        body = JSON.parse(flags.body);
      } catch (err) {
        throw new Error(
          `Invalid JSON for --body: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const data = await trelloRequest(arg2, { ...reqOpts, method, query, body });
    return { ok: true, method, path: arg2, data };
  }

  throw new Error(
    `Unknown Trello command: ${cmd}. Run with --help to see supported commands.`,
  );
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(process.argv[1]!).href === import.meta.url;

if (isMain) {
  runTrelloCli(process.argv.slice(2))
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error(
        JSON.stringify(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          null,
          2,
        ),
      );
      process.exit(1);
    });
}

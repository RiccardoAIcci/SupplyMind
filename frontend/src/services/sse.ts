export type SseEvent = { id?: number; event: string; data: Record<string, unknown> };

const normalize = (text: string) => text.replace(/\r\n?/g, "\n");

/** Parse complete SSE blocks. Both LF and CRLF frames are accepted. */
export function parseSseEvents(text: string): SseEvent[] {
  return normalize(text).split("\n\n").flatMap((block) => {
    if (!block.trim()) return [];
    const lines = block.split("\n");
    const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
    const id = lines.find((line) => line.startsWith("id:"))?.slice(3).trim();
    const dataLines = lines
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""));
    if (!event || !dataLines.length) return [];
    try {
      return [{
        id: id && /^\d+$/.test(id) ? Number(id) : undefined,
        event,
        data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
      }];
    } catch {
      return [];
    }
  });
}

export async function readSseResponse(response: Response, onChunk?: (events: SseEvent[]) => void): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let buffer = "";

  const flush = (chunk: string) => {
    if (!chunk) return;
    text += chunk;
    const events = parseSseEvents(chunk);
    if (events.length) onChunk?.(events);
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // Normalise CRLF frames as they arrive. A lone trailing \r is left in the
    // buffer so a CRLF pair split across chunks is joined on the next read.
    buffer = buffer.replace(/\r\n/g, "\n");
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    if (blocks.length) flush(`${blocks.join("\n\n")}\n\n`);
  }

  buffer += decoder.decode();
  buffer = normalize(buffer);
  // Flush the final frame even when the stream ends without a trailing blank line.
  if (buffer.trim()) flush(buffer);
  return text;
}

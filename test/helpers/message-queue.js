export function messageQueue(ws) {
  const items = [];
  const waiters = [];

  ws.on("message", (data, isBinary) => {
    const item = isBinary
      ? { kind: "binary", data: Buffer.from(data) }
      : { kind: "text", data: data.toString("utf8") };

    for (let i = 0; i < waiters.length; i++) {
      if (waiters[i].predicate(item)) {
        const waiter = waiters.splice(i, 1)[0];
        clearTimeout(waiter.timer);
        waiter.resolve(item);
        return;
      }
    }
    items.push(item);
  });

  return {
    next(predicate = () => true, timeout = 5000) {
      const index = items.findIndex(predicate);
      if (index >= 0) return Promise.resolve(items.splice(index, 1)[0]);

      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve };
        waiter.timer = setTimeout(() => {
          const at = waiters.indexOf(waiter);
          if (at >= 0) waiters.splice(at, 1);
          reject(new Error("timed out waiting for a websocket message"));
        }, timeout);
        waiters.push(waiter);
      });
    },

    async nextText(predicate = () => true, timeout) {
      const item = await this.next(
        (candidate) => {
          if (candidate.kind !== "text") return false;
          try {
            return predicate(JSON.parse(candidate.data));
          } catch {
            return false;
          }
        },
        timeout,
      );
      return JSON.parse(item.data);
    },

    nextBinary(timeout) {
      return this.next((candidate) => candidate.kind === "binary", timeout).then(
        (item) => item.data,
      );
    },
  };
}

export async function waitFor(predicate, timeout = 3000, interval = 10) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error("timed out waiting for condition");
}

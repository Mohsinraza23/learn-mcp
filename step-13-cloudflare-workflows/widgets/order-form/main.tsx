import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createOrderOutput, openOrderFormOutput } from "../../src/sales/results";
import type { CreateOrderInput } from "../../src/sales/schema";
import { Status } from "../shared/Status";
import { readResult, textOf, useWidget } from "../shared/useWidget";
import { OrderForm } from "./OrderForm";
import "../shared/styles.css";

function App() {
  const { app, connectError, state } = useWidget("Stockroom order form", openOrderFormOutput);

  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="order form" />;

  // How the widget calls a tool back through the host:
  //   widget  --callServerTool-->  host  --tools/call create_order-->  /mcp
  // The host sends it on the user's own connection, so the server checks the
  // token, re-reads the user's membership and the company from the database,
  // and runs create_order in that company's transaction, exactly as when the
  // model calls it. The widget sends only the order: no company or user ID.
  async function createOrder(order: CreateOrderInput) {
    if (!app) return { status: "error" as const, message: "Not connected to the chat." };
    try {
      const result = await app.callServerTool({ name: "create_order", arguments: order });
      const outcome = readResult(result, createOrderOutput);
      if (outcome.status === "ready") {
        // The model didn't make this call, so tell it what happened, without
        // adding a message to the chat. A host without this just skips it.
        void app
          .updateModelContext({ content: [{ type: "text", text: `The user created an order with the order form: ${textOf(result) ?? order.order_ref}` }] })
          .catch(() => undefined);
      }
      return outcome;
    } catch {
      return { status: "error" as const, message: "Couldn't reach the server, so nothing was saved. Try again; the same order number can never be saved twice." };
    }
  }

  return <OrderForm options={state.data} onSubmit={app ? createOrder : undefined} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

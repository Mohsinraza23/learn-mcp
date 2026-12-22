import type { Table } from "../../src/widgets/table";
import { labelOf, show } from "./format";
import { type Action, Panel, type PanelProps } from "./Panel";

export interface DataTableProps extends PanelProps {
  // The table shape the inventory tools answer with: named columns and rows.
  data: Table;
  empty?: string;
  // A button under the table, such as the next page.
  action?: Action;
}

// Rows and columns. Numbers and money line up on the right; long names wrap.
export function DataTable({ data, empty = "Nothing to show.", action, ...panel }: DataTableProps) {
  const right = (kind: string) => kind === "integer" || kind === "money";
  return (
    <Panel {...panel} action={action}>
      {data.rows.length === 0 ? (
        <p className="notice">{empty}</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                {data.columns.map((column) => (
                  <th key={column.name} scope="col" title={column.description} className={right(column.kind) ? "num" : undefined}>
                    {labelOf(column.name)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row, index) => (
                <tr key={index}>
                  {data.columns.map((column) => (
                    <td key={column.name} className={right(column.kind) ? "num" : column.kind === "text" ? "wrap" : undefined}>
                      {show(row[column.name])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

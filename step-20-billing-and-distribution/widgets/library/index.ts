// The dashboard's building blocks. Every screen in widgets/ is made of these
// five, and each takes the same title, caption, busy and error, plus its data.
//
//   KpiCard    one number, and how it compares    (CardRow puts several side by side)
//   DataTable  rows to look things up in
//   BarChart   one measure compared across groups or months
//   Form       fields and one button that sends them
//   Report     long work: progress, then the finished report
//
// They know nothing about the host or the tools, so tests render them alone.
// Colours, fonts and radii come from shared/styles.css, which follows the
// host's theme.
export { BarChart } from "./BarChart";
export { DataTable } from "./DataTable";
export { Form } from "./Form";
export { count, labelOf, rangeText } from "./format";
export { CardRow, KpiCard } from "./KpiCard";
export { ErrorNotice, Panel } from "./Panel";
export { Report } from "./Report";

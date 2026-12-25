import { createLibrary, defineComponent, Renderer, useRenderNode } from "@openuidev/react-lang";
import { createContext, memo, useContext, useId, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { z } from "zod/v4";
import { AnswerText } from "./AnswerText.tsx";
import { TableActions } from "./TableActions.tsx";

const Heading = defineComponent({
  name: "Heading",
  description: "A heading for the result or a section.",
  props: z.object({ text: z.string() }),
  component: ({ props }) => <h2 className="result-heading">{props.text}</h2>,
});

const Note = defineComponent({
  name: "Note",
  description: "Text that explains the result.",
  props: z.object({ text: z.string() }),
  component: ({ props }) => <p className="result-note">{props.text}</p>,
});

const Metric = defineComponent({
  name: "Metric",
  description: "A labeled result value and its scope.",
  props: z.object({ label: z.string(), formattedValue: z.string(), scope: z.string() }),
  component: ({ props }) => (
    <div className="metric-card">
      <span>{props.label}</span>
      <strong>{props.formattedValue}</strong>
      {props.scope && <span className="metric-scope">{props.scope}</span>}
    </div>
  ),
});

const DataTable = defineComponent({
  name: "DataTable",
  description: "A table with the columns and values chosen for this result.",
  props: z.object({ title: z.string(), headersJson: z.string(), formattedRowsJson: z.string() }),
  component: ({ props }) => {
    const headers = parseArray(props.headersJson, z.array(z.string()));
    const rows = parseArray(props.formattedRowsJson, z.array(z.array(z.string())));
    return <ResultTable title={props.title} headers={headers} rows={rows} />;
  },
});

function ResultTable({ title, headers, rows }: { title: string; headers: string[]; rows: string[][] }) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [edges, setEdges] = useState({ left: false, right: false });
  const overflow = edges.left || edges.right;
  useLayoutEffect(() => {
    const box = ref.current!;
    const measure = () => {
      const left = box.scrollLeft > 1;
      const right = box.scrollLeft + box.clientWidth < box.scrollWidth - 1;
      setEdges((prev) => prev.left === left && prev.right === right ? prev : { left, right });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(box.querySelector("table")!);
    box.addEventListener("scroll", measure);
    return () => {
      observer.disconnect();
      box.removeEventListener("scroll", measure);
    };
  }, []);
  const move = (direction: number) => {
    const box = ref.current!;
    box.scrollBy({ left: direction * box.clientWidth * .8 });
  };
  return <div className="result-table">
    <div className="table-nav">
      {overflow && title && <strong id={titleId}>{title}</strong>}
      <TableActions title={title} data={{ headers, rows }} />
      {overflow && <>
      <button className="icon-button" aria-label="向左滚动表格" title="向左滚动"
        aria-disabled={!edges.left} tabIndex={edges.left ? 0 : -1} onClick={() => edges.left && move(-1)}>
        <ChevronLeft aria-hidden />
      </button>
      <button className="icon-button" aria-label="向右滚动表格" title="向右滚动"
        aria-disabled={!edges.right} tabIndex={edges.right ? 0 : -1} onClick={() => edges.right && move(1)}>
        <ChevronRight aria-hidden />
      </button>
      </>}
    </div>
    <div className="table-wrap" ref={ref} tabIndex={0} role="region" aria-label="结果表格">
      <table aria-labelledby={overflow && title ? titleId : undefined}>
        {!overflow && title && <caption>{title}</caption>}
        <thead>
          <tr>{headers.map((text, index) => <th key={index} scope="col">{text}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              {row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>;
}

const Chart = defineComponent({
  name: "Chart",
  description: "A pie, bar, or line chart from the chosen result columns.",
  props: z.object({
    kind: z.enum(["pie", "bar", "line"]),
    title: z.string(),
    categoriesJson: z.string(),
    valuesJson: z.string(),
    formattedValuesJson: z.string(),
  }),
  component: ({ props }) => {
    const categories = parseArray(props.categoriesJson, z.array(z.string()));
    const values = parseArray(props.valuesJson, z.array(z.number()));
    const formatted = parseArray(props.formattedValuesJson, z.array(z.string()));
    const data = values.map((value, index) => ({ value, category: categories[index], display: formatted[index] }));
    if (!data.length || categories.length !== values.length || formatted.length !== values.length) return null;
    return (
      <figure className="chart" aria-label={props.title || chartNames[props.kind]}>
        {props.title && <figcaption>{props.title}</figcaption>}
        {props.kind === "pie" && <PieChart data={data} />}
        {props.kind === "bar" && <BarChart data={data} />}
        {props.kind === "line" && <LineChart data={data} />}
      </figure>
    );
  },
});

const Row = defineComponent({
  name: "Row",
  description: "Places result components beside one another when space allows.",
  props: z.object({ children: z.array(z.union([Heading.ref, Note.ref, Metric.ref, DataTable.ref, Chart.ref])) }),
  component: function ResultRow({ props }) {
    const renderNode = useRenderNode();
    return <div className="result-row">{renderNode(props.children)}</div>;
  },
});

// The parsed layout tells us whether this turn has a data table, without
// inspecting generated prose, table values or the OpenUI source string.
const AnswerContext = createContext("");

function Prose({ collapseTables }: { collapseTables?: boolean }) {
  const text = useContext(AnswerContext);
  return text ? <div className="response"><AnswerText text={text} collapseTables={collapseTables} /></div> : null;
}

const Stack = defineComponent({
  name: "Stack",
  description: "Renders result rows in their supplied order.",
  props: z.object({ rows: z.array(Row.ref) }),
  component: function ResultStack({ props }) {
    const renderNode = useRenderNode();
    const hasTable = props.rows.some(row => row.props.children.some(item => item.typeName === DataTable.name));
    return <>
      <Prose collapseTables={hasTable} />
      <section className="result-stack" aria-label="QueryMind 结果">{renderNode(props.rows)}</section>
    </>;
  },
});

export const openUiLibrary = createLibrary({
  components: [Stack, Row, Heading, Note, Metric, DataTable, Chart],
  root: "Stack",
});

export const TurnAnswer = memo(function TurnAnswer({ text, openui }: { text: string; openui?: string | null }) {
  return <AnswerContext value={text}>
    {openui ? <OpenUiResult response={openui} /> : <Prose />}
  </AnswerContext>;
});

export const OpenUiResult = memo(function OpenUiResult({ response }: { response: string }) {
  const [invalid, setInvalid] = useState<string>();
  if (invalid === response) return <><Prose /><p className="render-error" role="alert">结果显示失败，请重新查询。</p></>;
  return <Renderer response={response} library={openUiLibrary} isStreaming={false}
    onError={(errors) => { if (errors.some((error) => error.severity !== "warning")) setInvalid(response); }}
    onParseResult={(parsed) => {
      if (!parsed?.root || parsed.meta.incomplete || parsed.meta.unresolved.length || parsed.meta.errors.length) {
        setInvalid(response);
      }
    }} />;
});

type ChartPoint = { value: number; category: string; display: string };

const chartNames = { pie: "饼图", bar: "柱形图", line: "折线图" };
const chartColors = [
  "var(--series-green)", "var(--series-gold)", "var(--series-blue)", "var(--series-pink)", "var(--series-olive)",
];
const plot = { width: 480, height: 160, inset: 8, pointRadius: 3 };

function BarChart({ data }: { data: ChartPoint[] }) {
  const scale = chartScale(data);
  const origin = scale(0);
  return (
    <div className="bar-chart">
      {data.map(({ value, category, display }, index) => {
        const end = scale(value);
        return (
          <div className="bar-row" key={index}>
            <span>{category}</span>
            <div className="bar-track" aria-hidden="true">
              <i style={{ left: percent(Math.min(origin, end)), width: percent(Math.abs(end - origin)) }} />
            </div>
            <b>{display}</b>
          </div>
        );
      })}
    </div>
  );
}

// Link by data point, since category labels and colours may repeat.
function useChartFocus() {
  const [pinned, setPinned] = useState<number>();
  const [hovered, setHovered] = useState<number>();
  function target(indexAt: (event: MouseEvent) => number) {
    return {
      onPointerMove(event: PointerEvent) {
        if (event.pointerType === "mouse") setHovered(indexAt(event));
      },
      onPointerLeave() { setHovered(undefined); },
      onClick(event: MouseEvent) {
        const index = indexAt(event);
        setHovered(undefined);
        setPinned((previous) => previous === index ? undefined : index);
      },
    };
  }
  return { active: hovered ?? pinned, pinned, target };
}

function PieChart({ data }: { data: ChartPoint[] }) {
  const focus = useChartFocus();
  const max = Math.max(...data.map(({ value }) => value));
  const size = max > 0 ? max : 1;
  const weights = data.map(({ value }) => value / size);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let offset = 0;
  const ends: number[] = [];
  const segments = data.map((_, index) => {
    const start = offset;
    offset += weights[index] / (total || 1);
    ends.push(offset);
    const ink = chartColors[index % chartColors.length];
    const color = focus.active === undefined || focus.active === index ? ink : `color-mix(in srgb, ${ink} 24%, var(--surface))`;
    return `${color} ${percent(start)} ${percent(offset)}`;
  });
  const canDraw = data.every(({ value }) => value >= 0) && total > 0;
  function sectorAt({ currentTarget, clientX, clientY }: MouseEvent) {
    const box = currentTarget.getBoundingClientRect();
    const angle = Math.atan2(clientX - box.left - box.width / 2, box.top + box.height / 2 - clientY);
    const fraction = (angle / (2 * Math.PI) + 1) % 1;
    return ends.findIndex((end) => end > fraction);
  }
  return (
    <div className="pie-layout">
      {canDraw && <div className="pie" aria-hidden="true" {...focus.target(sectorAt)}
        style={{ background: `conic-gradient(${segments.join(", ")})` }} />}
      <ChartLegend data={data} swatches={canDraw} focus={canDraw ? focus : undefined} />
    </div>
  );
}

function LineChart({ data }: { data: ChartPoint[] }) {
  const focus = useChartFocus();
  const scale = chartScale(data);
  const points = data.map(({ value }, index) => ({
    x: plot.inset + (plot.width - 2 * plot.inset) * (data.length === 1 ? 0.5 : index / (data.length - 1)),
    y: plot.height - plot.inset - (plot.height - 2 * plot.inset) * scale(value),
  }));
  function pointAt({ currentTarget, clientX }: MouseEvent) {
    const box = currentTarget.getBoundingClientRect();
    const x = (clientX - box.left) / box.width * plot.width;
    const position = (x - plot.inset) / (plot.width - 2 * plot.inset);
    return Math.round(Math.max(0, Math.min(1, position)) * (points.length - 1));
  }
  const active = focus.active === undefined ? undefined : points[focus.active];
  const label = focus.active === undefined ? undefined : data[focus.active];
  return (
    <>
      <div className="line-plot" aria-hidden="true">
        <svg className="line-chart" {...focus.target(pointAt)}>
          {active && <line x1={percent(active.x / plot.width)} x2={percent(active.x / plot.width)} y1="0" y2="100%" />}
          {/* Scale the series to the available height without stretching the point markers. */}
          <svg viewBox={`0 0 ${plot.width} ${plot.height}`} preserveAspectRatio="none">
            <polyline points={points.map(({ x, y }) => `${x},${y}`).join(" ")} />
          </svg>
          {points.map(({ x, y }, index) => <circle key={index} cx={percent(x / plot.width)} cy={percent(y / plot.height)}
            r={index === focus.active ? plot.pointRadius * 2 : plot.pointRadius} />)}
        </svg>
        {active && label && <span className="plot-value" data-label={`${label.category}  ${label.display}`}
          style={{ "--x": percent(active.x / plot.width), [active.y < plot.height / 2 ? "bottom" : "top"]: 0 } as CSSProperties} />}
      </div>
      <ChartLegend data={data} focus={focus} />
    </>
  );
}

function ChartLegend({ data, swatches, focus }: {
  data: ChartPoint[]; swatches?: boolean; focus?: ReturnType<typeof useChartFocus>;
}) {
  const [cursor, setCursor] = useState(0);
  const last = data.length - 1;
  return (
    <div className="legend" role={focus ? "toolbar" : undefined} aria-label={focus ? "图例" : undefined}
      aria-description={focus ? "方向键切换，回车选中或取消" : undefined}
      aria-orientation={focus ? (swatches ? "vertical" : "horizontal") : undefined}
      onKeyDown={(event) => {
        if (!focus) return;
        const destinations: Record<string, number> = {
          ArrowLeft: cursor - 1, ArrowUp: cursor - 1, ArrowRight: cursor + 1, ArrowDown: cursor + 1,
          Home: 0, End: last,
        };
        if (!Object.hasOwn(destinations, event.key)) return;
        event.preventDefault();
        const next = Math.max(0, Math.min(last, destinations[event.key]));
        event.currentTarget.querySelectorAll("button")[next].focus();
      }}>
      {data.map(({ category, display }, index) => {
        const label = <>
          {swatches && <i aria-hidden="true" style={{ background: chartColors[index % chartColors.length] }} />}
          <span>{category}</span>
          <b>{display}</b>
        </>;
        return focus ? <button key={index} type="button" aria-pressed={focus.pinned === index}
          className={focus.active === index ? "highlighted" : undefined}
          tabIndex={cursor === index ? 0 : -1} onFocus={() => setCursor(index)}
          title="突出显示对应数据" {...focus.target(() => index)}>{label}</button> : <div key={index}>{label}</div>;
      })}
    </div>
  );
}

function chartScale(data: ChartPoint[]): (value: number) => number {
  const magnitude = Math.max(...data.map(({ value }) => Math.abs(value))) || 1;
  const normalized = data.map(({ value }) => value / magnitude);
  const min = Math.min(0, ...normalized);
  const max = Math.max(0, ...normalized);
  const range = max - min || 1;
  return (value) => (value / magnitude - min) / range;
}

function percent(ratio: number): string {
  return `${ratio * 100}%`;
}

function parseArray<T>(json: string, schema: z.ZodType<T[]>): T[] {
  try {
    const result = schema.safeParse(JSON.parse(json));
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

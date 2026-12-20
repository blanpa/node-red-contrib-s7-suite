/** The CPU's operating mode as the backend reports it. */
export type OperatingMode = 'run' | 'stop' | 'startup' | 'hold' | 'unknown' | string;

/**
 * One entry of the CPU's diagnostic buffer. Over S7comm (snap7) it carries the event ID and its
 * information bytes; over the Web API the texts the CPU has for it.
 */
export interface DiagnosticEntry {
  /** When the event happened, from the CPU clock. */
  time: Date | null;
  /** The event ID, e.g. 0x4302 (shown by STEP 7 as 16#4302). S7comm. */
  id?: number;
  /** The event ID as STEP 7 shows it, e.g. "16#4302". S7comm. */
  idHex?: string;
  /** Event class: the top four bits of the ID (4 = mode transition, 3 = asynchronous error, ...). S7comm. */
  eventClass?: number;
  /** The event's information bytes, as hex. Their meaning depends on the event. S7comm. */
  info?: string;
  /** What happened, in a line. Web API. */
  text?: string;
  /** The longer description. Web API. */
  longText?: string;
  /** What to do about it. Web API. */
  helpText?: string;
  /** "incoming" or "outgoing" for an event that comes and goes. Web API. */
  status?: string;
  /** The event's text list and text, which identify it. Web API. */
  textlistId?: number;
  textId?: number;
}

/** Identity and state of the CPU. Fields the backend can't read are left out. */
export interface CpuInfo {
  orderCode?: string;
  firmware?: string;
  moduleTypeName?: string;
  moduleName?: string;
  serialNumber?: string;
  plantName?: string;
  copyright?: string;
  mode?: OperatingMode;
  /** Protection levels from the CPU (S7-300/400) */
  protection?: Record<string, number>;
  [key: string]: unknown;
}

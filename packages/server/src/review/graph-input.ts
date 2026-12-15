/** Read-only projections of the records needed to draw a work graph. */
/** The fields of a Ratchet attempt record the graph reads. Ratchet's records are read leniently. */
export interface GraphAttempt {
  n: number
  /** Set by this server's reader on the try it synthesised from the lease (the running one). */
  running?: boolean
  runner?: string | null
  outcome?: string | null
  startedAt?: string | null
  endedAt?: string | null
  commit?: string | null
  reverted?: { batch?: number | null; revert?: string | null; at?: string | null } | null
  /** Ratchet's record: guidance reached the worker during this try. */
  steered?: boolean | null
}

/** The fields of a Ratchet task record (`tasks/<id>.json`) the graph reads. */
export interface GraphTask {
  id: string
  title?: string
  status?: string
  statusReason?: string | null
  priority?: number
  element?: string | null
  requirements?: readonly string[] | null
  deps?: readonly string[] | null
  replacementTaskId?: string | null
  flags?: readonly string[] | null
  attempts?: readonly GraphAttempt[] | null
  accepted?: { commit?: string | null; at?: string | null; receipt?: string | null } | null
  lease?: { attempt?: number | null; startedAt?: string | null } | null
  createdAt?: string | null
  updatedAt?: string | null
}

export interface GraphRequirement {
  id: string
  source?: string | null
  disposition?: string | null
  acceptance?: readonly string[] | null
}

export interface GraphElement {
  id: string
  title?: string | null
  required?: boolean | null
  requirements?: readonly string[] | null
}

export interface GraphInput {
  tasks: readonly GraphTask[]
  /** `discovery.json` → `approved`, when a plan was approved. */
  discovery?: { requirements?: readonly GraphRequirement[] | null; elements?: readonly GraphElement[] | null } | null
  /** Ratchet's derived review state per element, when known (`discoveryView`). */
  elementStates?: Readonly<Record<string, string>>
  /** `config.mission.requirements`, used when there is no approved discovery plan. */
  missionRequirements?: Readonly<Record<string, Omit<GraphRequirement, 'id'>>> | null
  /** Runner of each running try, keyed `<taskId>/<n>`, from the activity file or the journal. */
  runningRunners?: Readonly<Record<string, string>>
  /**
   * Running tries guidance has already reached, keyed `<taskId>/<n>` (Ratchet records it only when the try
   * ends; the server knows it from the runner's receipt as soon as the worker reads the message).
   */
  guidedRunning?: ReadonlySet<string>
  /** The moment the graph describes. */
  at: string
}

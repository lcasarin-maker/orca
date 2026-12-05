import { workerAcquiredAccountForDispatch } from '../../../../orchestration/workers/lifecycle/worker-acquired-account'
import { OrchestrationError } from '../../../../orchestration/orchestration-error'
import { defineOrchestrationMethod } from '../access/orchestration-method-access'
import { exposeDispatchContext } from './observation/dispatch-context-exposure'
import {
  exposeObservation,
  exposeWorker,
  inspectWorkerTerminal,
  projectFleetWorker,
  showContextOnlyWorker
} from './observation/worker-observation'
import { exposeWorkerTerminalResource } from './release/worker-terminal-resource-presentation'
import { liveWorkerTerminalAutoReleaseAt } from '../../../../orchestration/terminal-authority/release/worker-terminal-ownership'
import { showFederatedWorker } from '../../../../orchestration/legacy-remote-home/federated-worker-show'
import { settleRestartCutWorkerStart } from '../../../../orchestration/db/worker-dispatch/restart-cut-worker-start'
import { WorkerDispatchParams } from '../../../../../../shared/rpc-contract/orchestration/orchestration-worker-control-params'

export const ORCHESTRATION_WORKER_SHOW_METHOD = defineOrchestrationMethod({
  name: 'orchestration.workerShow',
  access: { kind: 'reads', targets: { dispatch: 'dispatch' } },
  permission: 'workspace',
  params: WorkerDispatchParams,
  handler: async (params, { runtime }) => {
    const db = runtime.getOrchestrationDb()
    const dispatch = db.getDispatchContextById(params.dispatch)
    let worker = db.getWorkerDispatch(params.dispatch)
    if (!dispatch) {
      throw new OrchestrationError(
        'dispatch_not_found',
        `Worker Dispatch ${params.dispatch} was not found.`
      )
    }
    const federated = db.getFederatedDispatch(params.dispatch)
    if (federated) {
      return showFederatedWorker({
        runtime,
        db,
        dispatchId: params.dispatch,
        dispatch,
        federated
      })
    }
    if (!worker) {
      return showContextOnlyWorker(runtime, db, dispatch)
    }
    if (worker.state === 'starting') {
      worker = settleRestartCutWorkerStart(db, params.dispatch, runtime.getRuntimeId()) ?? worker
    } else if (
      worker.state === 'stopping' &&
      worker.runtime_epoch &&
      worker.runtime_epoch !== runtime.getRuntimeId()
    ) {
      worker = db.markWorkerStopUnknown(
        params.dispatch,
        'The runtime restarted before worker-stop reached a terminal receipt.'
      )
    }
    const observation = await inspectWorkerTerminal(runtime, db, params.dispatch)
    const resource = db.getWorkerTerminalResourceByOwner(params.dispatch)
    return {
      dispatch: exposeDispatchContext(dispatch),
      worker: exposeWorker(worker),
      // Why: the fleet verdict, so worker-show and worker-list cannot disagree.
      projection: projectFleetWorker(runtime, db, params.dispatch),
      currentSessionAccount: workerAcquiredAccountForDispatch(
        db,
        params.dispatch,
        worker.agent_terminal_handle
      ),
      terminal: observation.exact ? observation.terminal : null,
      observation: exposeObservation(observation),
      terminalResource: resource ? exposeWorkerTerminalResource(resource) : null,
      autoReleaseAt: liveWorkerTerminalAutoReleaseAt(resource),
      coordinatedFrom: db.getPeerRun(dispatch.run_id)?.home_label ?? null
    }
  }
})

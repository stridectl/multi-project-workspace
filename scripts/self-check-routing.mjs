export const SELF_CHECK_AI_DOCTOR = 'ai-doctor.mjs'
export const SELF_CHECK_SYSTEMD = 'check-systemd-units.mjs'

export function createSelfCheckPlan() {
  return [
    ['lint'],
    ['test'],
    ['build'],
    ['files', 'scan'],
    ['folders', 'scan'],
    ['git-context', 'scan'],
    ['tools', 'scan'],
    ['environment', 'scan'],
    ['files', 'check'],
    ['folders', 'check'],
    ['git-context', 'check'],
    ['tools', 'check'],
    ['environment', 'check'],
    [SELF_CHECK_AI_DOCTOR, '--strict'],
    [SELF_CHECK_SYSTEMD]
  ]
}

export function resolveSelfCheckStep(step, { offline = false } = {}) {
  const [name, ...stepArgs] = step

  if (name === SELF_CHECK_AI_DOCTOR) {
    const args = stepArgs.filter((arg) => arg !== '--offline')
    if (offline) args.push('--offline')
    return {
      script: name,
      args,
      providerProbes: !offline
    }
  }

  if (name === SELF_CHECK_SYSTEMD) {
    return {
      script: name,
      args: [],
      providerProbes: false
    }
  }

  return {
    script: null,
    args: [...step],
    providerProbes: false
  }
}

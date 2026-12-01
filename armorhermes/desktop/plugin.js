import { host, STATUSBAR_AREAS } from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx } from 'react/jsx-runtime'

const POLL_MS = 15000
const UNKNOWN = { state: 'unknown', label: 'ArmorIQ: status unavailable', detail: '' }
const COLOR = {
  block: 'var(--ui-text-secondary)',
  monitor: 'var(--ui-text-tertiary)',
  down: 'var(--ui-text-warning, #b45309)',
  unknown: 'var(--ui-text-tertiary)'
}

function ArmorStatus({ ctx }) {
  const [status, setStatus] = useState(UNKNOWN)
  useEffect(() => {
    let live = true
    const load = () =>
      ctx
        .rest('/status')
        .then((next) => live && setStatus(next && typeof next.label === 'string' ? next : UNKNOWN))
        .catch(() => live && setStatus(UNKNOWN))
    load()
    const stop = ctx.setInterval(load, POLL_MS)
    return () => {
      live = false
      stop()
    }
  }, [])
  return jsx('button', {
    type: 'button',
    title: status.detail || status.label,
    className: 'px-1.5 text-[0.6875rem]',
    style: { color: COLOR[status.state] || COLOR.unknown },
    onClick: () => host.notify({ kind: status.state === 'down' ? 'warning' : 'info', message: status.detail || status.label }),
    children: status.label
  })
}

export default {
  id: 'armorhermes',
  name: 'ArmorIQ',
  register(ctx) {
    ctx.register({
      id: 'status',
      area: STATUSBAR_AREAS.right,
      order: 140,
      render: () => jsx(ArmorStatus, { ctx })
    })
  }
}

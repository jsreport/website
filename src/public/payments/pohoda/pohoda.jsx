import '@babel/polyfill'
import React, { useState, useEffect } from 'react'
import { saveAs } from 'filesaver.js-npm'
import moment from 'moment'
import Spinner from '../spinner'

const POLL_INTERVAL = 5000
const START_TIMEOUT = 10 * 60 * 1000

async function checkResponse (res) {
  if (!res.ok) {
    throw new Error(await res.text())
  }
  return res
}

async function getStatus (api) {
  const res = await checkResponse(await fetch(`${api}/status`))
  return res.json()
}

async function downloadRdp (api) {
  const res = await checkResponse(await fetch(`${api}/rdp`))
  saveAs(await res.blob(), 'pohoda.rdp')
}

function phaseFromStatus (s) {
  if (s.stopTask) {
    return 'stopping'
  }
  if (s.powerState === 'running' && s.rdpReady) {
    return 'ready'
  }
  if (s.powerState === 'running' || s.powerState === 'starting') {
    return 'starting'
  }
  if (s.powerState === 'deallocating' || s.powerState === 'stopping') {
    return 'stopping'
  }
  return 'stopped'
}

function formatDuration (ms) {
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) {
    return 'méně než minutu'
  }
  const days = Math.floor(minutes / (24 * 60))
  const hours = Math.floor(minutes / 60) % 24
  return [days && `${days} d`, (days || hours) && `${hours} h`, `${minutes % 60} min`].filter(Boolean).join(' ')
}

const PHASE_HEADERS = {
  loading: { color: 'fg-grayLight', title: 'Zjišťuji stav počítače...' },
  stopped: { color: 'fg-grayLight', title: 'Počítač je vypnutý' },
  starting: { color: 'fg-orange', title: 'Počítač se spouští' },
  ready: { color: 'fg-green', title: 'Počítač běží' },
  stopping: { color: 'fg-orange', title: 'Počítač se vypíná' },
  error: { color: 'fg-red', title: 'Něco se pokazilo' }
}

function StatusHeader ({ phase }) {
  const { color, title } = PHASE_HEADERS[phase]
  return (
    <div style={{ marginBottom: '1.5rem' }}>
      <i className={`icon-screen ${color}`} style={{ fontSize: '4rem' }} />
      <h3 className={color} style={{ marginTop: '0.5rem' }}>{title}</h3>
    </div>
  )
}

function StatusDetail ({ phase, status, now }) {
  if (!status || (phase !== 'ready' && phase !== 'stopped')) {
    return null
  }
  const since = status.since && moment(status.since)
  const backup = status.lastBackup
  return (
    <div className='fg-grayLight' style={{ fontSize: '0.85rem', marginTop: '2rem' }}>
      {since && (
        <p>{phase === 'ready' ? 'Běží' : 'Vypnutý'} od {since.format('D. M. YYYY H:mm')} ({formatDuration(now - since.valueOf())})</p>
      )}
      {backup && (
        <p>
          Poslední záloha {moment(backup.time).format('D. M. YYYY H:mm')}{backup.ok ? '' : ' se nepodařila, administrátor byl upozorněn'}
        </p>
      )}
    </div>
  )
}

export default ({ match }) => {
  const api = `/api/payments/pohoda/${match.params.secret}`
  // loading | stopped | starting | ready | stopping | error
  const [phase, setPhase] = useState('loading')
  const [message, setMessage] = useState('')
  const [elapsed, setElapsed] = useState(0)
  const [status, setStatus] = useState(null)
  const [now, setNow] = useState(Date.now())
  const [warning, setWarning] = useState('')

  useEffect(() => {
    const ticker = setInterval(() => setNow(Date.now()), 30000)
    return () => clearInterval(ticker)
  }, [])

  const busy = phase === 'starting' || phase === 'stopping'

  function fail (prefix, e) {
    console.error(e)
    setPhase('error')
    setMessage(`${prefix}: ${e.message}`)
  }

  async function ready (msg) {
    setPhase('ready')
    setMessage(msg)
    try {
      await downloadRdp(api)
    } catch (e) {
      fail('Stažení RDP souboru selhalo', e)
    }
  }

  useEffect(() => {
    getStatus(api)
      .then(s => {
        setStatus(s)
        const p = phaseFromStatus(s)
        setPhase(p)
        if (p === 'ready' || p === 'starting') {
          setWarning('Počítač už je zapnutý, možná na něm právě někdo pracuje. Než se připojíš nebo ho vypneš, raději zavolej.')
        }
      })
      .catch(e => fail('Nepodařilo se zjistit stav počítače', e))
  }, [])

  useEffect(() => {
    if (!busy) {
      return
    }

    const startedAt = Date.now()
    // to recognize if the backup failed now, the backup skipped because of running POHODA doesn't change lastBackup
    const backupBefore = status && status.lastBackup
    setElapsed(0)
    const ticker = setInterval(() => setElapsed(Math.round((Date.now() - startedAt) / 1000)), 1000)

    let cancelled = false
    let timer

    async function poll () {
      let s
      try {
        s = await getStatus(api)
      } catch (e) {
        return !cancelled && fail('Nepodařilo se zjistit stav počítače', e)
      }
      if (cancelled) {
        return
      }
      setStatus(s)
      setNow(Date.now())

      if (phase === 'starting') {
        if (s.rdpReady) {
          return ready('Otevři stažený soubor pohoda.rdp a přihlas se.')
        }
        if (Date.now() - startedAt > START_TIMEOUT) {
          return fail('Spuštění selhalo', new Error('počítač nenaběhl do 10 minut'))
        }
        setMessage(s.powerState === 'running'
          ? 'Startují Windows, čekám až se půjde připojit přes RDP (cca 1 min)...'
          : 'Spouštím vzdálený počítač...')
      } else {
        if (!s.stopTask && (s.powerState === 'deallocated' || s.powerState === 'stopped')) {
          setPhase('stopped')
          setMessage('')
          if (s.lastBackup && !s.lastBackup.ok && (!backupBefore || backupBefore.time !== s.lastBackup.time)) {
            setWarning('Počítač je vypnutý, jen se nepodařilo udělat zálohu POHODy. Nic se neděje, administrátor byl upozorněn.')
          }
          return
        }
        if (!s.stopTask && s.stopError) {
          return fail('Vypnutí selhalo', new Error(s.stopError))
        }
        setMessage(s.stopTask === 'backup'
          ? 'Zálohuji data POHODy, může to trvat několik minut...'
          : 'Vypínám vzdálený počítač...')
      }

      timer = setTimeout(poll, POLL_INTERVAL)
    }

    poll()

    return () => {
      cancelled = true
      clearTimeout(timer)
      clearInterval(ticker)
    }
  }, [phase])

  async function start () {
    setPhase('starting')
    setMessage('Spouštím vzdálený počítač...')
    try {
      await checkResponse(await fetch(`${api}/start`, { method: 'POST' }))
    } catch (e) {
      fail('Spuštění selhalo', e)
    }
  }

  async function stop () {
    if (!window.confirm('Máš uloženou práci a zavřenou POHODu? Se spuštěnou POHODou se neprovede záloha.')) {
      return
    }
    setWarning('')
    setMessage('Zálohuji data POHODy, může to trvat několik minut...')
    try {
      await checkResponse(await fetch(`${api}/stop`, { method: 'POST' }))
      // start polling only after the server started the stop, so we don't read the error of a previous stop
      setPhase('stopping')
    } catch (e) {
      fail('Vypnutí selhalo', e)
    }
  }

  return (
    <div className='fg-gray'>
      <div className='section bg-darkCyan'>
        <div className='text-center'>
          <h2 className='fg-white buy-title'>POHODA</h2>
        </div>
      </div>
      <div className='grid container small section'>
        <div className='row text-center'>
          <StatusHeader phase={phase} />
          {warning && (
            <p className='fg-orange' style={{ marginBottom: '1.5rem' }}>
              <i className='icon-warning' style={{ marginRight: '0.5rem' }} />
              {warning}
            </p>
          )}
        </div>
        <div className='row text-center'>
          {(phase === 'stopped' || phase === 'error') && (
            <button className='button success' style={{ marginRight: '10px' }} onClick={() => start()}>
              Spusť vzdálený počítač s POHODou
            </button>
          )}
          {phase === 'ready' && (
            <button className='button info' style={{ marginRight: '10px' }} onClick={() => downloadRdp(api).catch(e => fail('Stažení RDP souboru selhalo', e))}>
              Stáhni RDP soubor
            </button>
          )}
          {(phase === 'ready' || phase === 'error') && (
            <button className='button success' onClick={() => stop()}>
              Vypni vzdálený počítač s POHODou
            </button>
          )}
        </div>
        <div className='row text-center'>
          <Spinner loading={busy || phase === 'loading'} />
          {message && <p>{message}{busy && ` (${elapsed} s)`}</p>}
          <StatusDetail phase={phase} status={status} now={now} />
        </div>
      </div>
    </div>
  )
}

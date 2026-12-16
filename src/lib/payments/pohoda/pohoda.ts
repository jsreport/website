import * as logger from '../../utils/logger'
import { sendEmail } from '../../utils/mailer'
import * as net from 'net'
import { createBackupScript } from './backupScript'
const axios = require('axios')

const COMPUTE_API_VERSION = '2024-07-01'
const NETWORK_API_VERSION = '2024-05-01'
const RDP_PORT = 3389
const BACKUP_TIMEOUT = 30 * 60 * 1000
const ADMIN_EMAIL = 'jan.blaha@jsreport.net'

// the stop runs in background, because the backup takes minutes, the client polls the status
let stopTask: { step: 'backup' | 'deallocate' } = null
let stopError: string = null
let lastBackup: { time: Date, ok: boolean, error?: string } = null

let tokenCache: { token: string, expiresAt: number } = null

function env(name: string): string {
    const value = process.env[name]
    if (!value) {
        throw new Error(`Missing env variable ${name}`)
    }
    return value
}

const vmName = () => env('POHODA_VM_NAME')
// the public ip is created on start and deleted on stop, because azure bills it also when the VM is deallocated
const publicIpName = () => `${vmName()}-ip`

async function getToken(): Promise<string> {
    if (tokenCache && tokenCache.expiresAt > Date.now()) {
        return tokenCache.token
    }

    const body = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: env('AZURE_CLIENT_ID'),
        client_secret: env('AZURE_CLIENT_SECRET'),
        scope: 'https://management.azure.com/.default'
    }).toString()

    const res = await axios.post(`https://login.microsoftonline.com/${env('AZURE_TENANT_ID')}/oauth2/v2.0/token`, body, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    })
    // refresh a minute before the real expiration
    tokenCache = { token: res.data.access_token, expiresAt: Date.now() + (res.data.expires_in - 60) * 1000 }
    return tokenCache.token
}

function resourceGroupUrl() {
    return `https://management.azure.com/subscriptions/${env('AZURE_SUBSCRIPTION_ID')}/resourceGroups/${env('POHODA_RESOURCE_GROUP')}`
}

function vmUrl(action = '') {
    return `${resourceGroupUrl()}/providers/Microsoft.Compute/virtualMachines/${vmName()}${action}?api-version=${COMPUTE_API_VERSION}`
}

function networkUrl(resourceId: string) {
    return `https://management.azure.com${resourceId}?api-version=${NETWORK_API_VERSION}`
}

async function azureRawRequest(token: string, method: string, url: string, data = null) {
    try {
        return await axios({ method, url, data, headers: { Authorization: `Bearer ${token}` } })
    } catch (e) {
        const azureError = e.response && e.response.data && e.response.data.error
        throw azureError ? new Error(`Azure ${method.toUpperCase()} failed: ${azureError.message}`) : e
    }
}

async function azureRequest(token: string, method: string, url: string, data = null) {
    const res = await azureRawRequest(token, method, url, data)
    return res.data
}

const azureGet = (token: string, url: string) => azureRequest(token, 'get', url)
const azurePost = (token: string, url: string) => azureRequest(token, 'post', url)
const azurePut = (token: string, url: string, data) => azureRequest(token, 'put', url, data)
const azureDelete = (token: string, url: string) => azureRequest(token, 'delete', url)

async function waitForProvisioning(token: string, url: string) {
    const start = Date.now()
    while (true) {
        const resource = await azureGet(token, url)
        const state = resource.properties.provisioningState
        if (state === 'Succeeded') {
            return resource
        }
        if (state === 'Failed' || Date.now() - start > 2 * 60 * 1000) {
            throw new Error(`Provisioning of ${resource.id} ended with ${state}`)
        }
        await new Promise(resolve => setTimeout(resolve, 2000))
    }
}

async function getInstanceView(token: string) {
    const instanceView = await azureGet(token, vmUrl('/instanceView'))
    const powerState = (instanceView.statuses || []).find(s => s.code.startsWith('PowerState/'))
    // time of the last finished VM operation, so when it was started or deallocated
    const provisioningState = (instanceView.statuses || []).find(s => s.code.startsWith('ProvisioningState/'))
    return {
        powerState: powerState ? powerState.code.replace('PowerState/', '') : 'unknown',
        since: provisioningState ? provisioningState.time : null
    }
}

async function getNic(token: string) {
    const vm = await azureGet(token, vmUrl())
    const nicUrl = networkUrl(vm.properties.networkProfile.networkInterfaces[0].id)
    const nic = await azureGet(token, nicUrl)
    return { vm, nic, nicUrl, ipConfig: nic.properties.ipConfigurations[0] }
}

async function getPublicIp(token: string): Promise<string> {
    const { ipConfig } = await getNic(token)
    const publicIpRef = ipConfig.properties.publicIPAddress
    if (!publicIpRef) {
        return null
    }
    const publicIp = await azureGet(token, networkUrl(publicIpRef.id))
    return publicIp.properties.ipAddress
}

async function attachPublicIp(token: string) {
    const { vm, nic, nicUrl, ipConfig } = await getNic(token)
    if (ipConfig.properties.publicIPAddress) {
        return
    }

    logger.info(`Creating public IP ${publicIpName()}`)
    const publicIpUrl = `${resourceGroupUrl()}/providers/Microsoft.Network/publicIPAddresses/${publicIpName()}?api-version=${NETWORK_API_VERSION}`
    await azurePut(token, publicIpUrl, {
        location: vm.location,
        sku: { name: 'Standard' },
        properties: { publicIPAllocationMethod: 'Static' }
    })
    const publicIp = await waitForProvisioning(token, publicIpUrl)

    ipConfig.properties.publicIPAddress = { id: publicIp.id }
    await azurePut(token, nicUrl, nic)
    await waitForProvisioning(token, nicUrl)
}

async function removePublicIp(token: string) {
    const { nic, nicUrl, ipConfig } = await getNic(token)
    const publicIpRef = ipConfig.properties.publicIPAddress
    if (!publicIpRef) {
        return
    }

    logger.info(`Removing public IP ${publicIpRef.id}`)
    delete ipConfig.properties.publicIPAddress
    await azurePut(token, nicUrl, nic)
    await waitForProvisioning(token, nicUrl)
    await azureDelete(token, networkUrl(publicIpRef.id))
}

// returns false when the backup was skipped because POHODA is still running
async function runBackup(): Promise<boolean> {
    const res = await azureRawRequest(await getToken(), 'post', vmUrl('/runCommand'), {
        commandId: 'RunPowerShellScript',
        script: createBackupScript(env('POHODA_BACKUP_CONTAINER_URL')).split('\n')
    })
    const operationUrl = res.headers['azure-asyncoperation'] || res.headers.location

    const start = Date.now()
    while (true) {
        await new Promise(resolve => setTimeout(resolve, 10000))
        const operation = await azureRawRequest(await getToken(), 'get', operationUrl)
        const data = operation.data || {}
        if (data.status === 'Failed') {
            throw new Error(`Backup run command failed: ${data.error ? data.error.message : 'unknown error'}`)
        }

        const output = data.value || (data.properties && data.properties.output && data.properties.output.value)
        if (operation.status === 200 && output) {
            const stdOut = (output.find(o => o.code.includes('StdOut')) || {}).message || ''
            const stdErr = (output.find(o => o.code.includes('StdErr')) || {}).message || ''
            logger.info(`POHODA backup output: ${stdOut} ${stdErr}`)
            if (stdOut.includes('BACKUP_SKIPPED')) {
                return false
            }
            if (!stdOut.includes('BACKUP_OK')) {
                // the first stderr line is the thrown message, the rest is the powershell position info
                const reason = stdErr.trim() ? stdErr.trim().split(/\r?\n/)[0] : stdOut.trim().split(/\r?\n/).pop()
                throw Object.assign(new Error(`Backup failed: ${reason.slice(0, 500)}`), { output: `${stdOut}\n${stdErr}` })
            }
            return true
        }

        if (Date.now() - start > BACKUP_TIMEOUT) {
            throw new Error('Backup timed out')
        }
    }
}

function escapeHtml(text: string) {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function notifyAdmin(subject: string, error: Error & { output?: string }) {
    return sendEmail({
        to: ADMIN_EMAIL,
        subject,
        content: `<p>${escapeHtml(error.message)}</p>` + (error.output ? `<pre>${escapeHtml(error.output)}</pre>` : '')
    })
}

function isPortOpen(host: string, port: number, timeout = 3000): Promise<boolean> {
    return new Promise(resolve => {
        const socket = net.connect({ host, port })
        const timer = setTimeout(() => done(false), timeout)
        function done(open: boolean) {
            clearTimeout(timer)
            socket.destroy()
            resolve(open)
        }
        socket.once('connect', () => done(true))
        socket.once('error', () => done(false))
    })
}

function createRdp(ip: string) {
    return [
        `full address:s:${ip}:${RDP_PORT}`,
        `username:s:${env('POHODA_VM_USERNAME')}`,
        'prompt for credentials:i:1',
        'screen mode id:i:2',
        'redirectclipboard:i:1',
        'drivestoredirect:s:*'
    ].join('\r\n') + '\r\n'
}

export async function pohodaStatus() {
    const token = await getToken()
    const { powerState, since } = await getInstanceView(token)

    let rdpReady = false
    if (powerState === 'running') {
        const ip = await getPublicIp(token)
        rdpReady = ip != null && await isPortOpen(ip, RDP_PORT)
    }

    return { powerState, rdpReady, since, stopTask: stopTask && stopTask.step, stopError, lastBackup }
}

export async function startPohoda() {
    if (stopTask) {
        throw new Error(`VM ${vmName()} is being stopped right now`)
    }
    const token = await getToken()
    await attachPublicIp(token)

    const { powerState } = await getInstanceView(token)
    if (powerState !== 'running' && powerState !== 'starting') {
        logger.info(`Starting VM ${vmName()}`)
        // azure returns 202 and starts the VM asynchronously, the client polls the status
        await azurePost(token, vmUrl('/start'))
    }
}

export async function pohodaRdp(): Promise<string> {
    const token = await getToken()
    const ip = await getPublicIp(token)
    if (!ip) {
        throw new Error(`Public IP address of VM ${vmName()} is not assigned, is the VM running?`)
    }
    return createRdp(ip)
}

async function runStop() {
    const errors = []
    try {
        const token = await getToken()

        if ((await getInstanceView(token)).powerState === 'running') {
            try {
                logger.info(`Backing up POHODA on VM ${vmName()}`)
                if (await runBackup()) {
                    lastBackup = { time: new Date(), ok: true }
                } else {
                    // the user was warned before the stop, so this isn't reported as an error
                    logger.info('POHODA backup skipped, POHODA is still running')
                }
            } catch (e) {
                logger.error('POHODA backup failed', e)
                lastBackup = { time: new Date(), ok: false, error: e.message }
                await notifyAdmin(`POHODA backup on VM ${vmName()} failed`, e)
            }
        }

        stopTask.step = 'deallocate'
        try {
            await removePublicIp(token)
        } catch (e) {
            errors.push(`removing public IP failed: ${e.message}`)
        }

        logger.info(`Deallocating VM ${vmName()}`)
        // deallocate instead of power off, so the VM compute isn't billed
        await azurePost(await getToken(), vmUrl('/deallocate'))
    } catch (e) {
        errors.push(e.message)
    } finally {
        stopTask = null
    }

    if (errors.length) {
        stopError = errors.join(', ')
        logger.error(`Stopping VM ${vmName()} failed: ${stopError}`)
        await notifyAdmin(`Stopping VM ${vmName()} failed`, new Error(stopError))
    }
}

export async function stopPohoda() {
    if (stopTask) {
        return
    }
    stopTask = { step: 'backup' }
    stopError = null
    runStop()
}

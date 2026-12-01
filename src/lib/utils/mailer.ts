import { inspect } from 'util'
import sendgrid from '@sendgrid/mail'
import * as logger from './logger.js'

export type Email = {
  to: string,
  subject: string,
  content: string
}

export const sendEmail = async (Mail: Email) => {
  sendgrid.setApiKey(process.env.SENDGRID)
  const recipients = [...new Set(Mail.to.split(','))]
  
  logger.info(`Sending email (${Mail.subject}) to ${recipients.join(',')}`)

  const msg = {
    from: 'sales@jsreport.net',
    to: recipients,
    subject: Mail.subject,
    html: Mail.content
  }

  try {
    await sendgrid.send(msg)
    logger.info('sent succesfully')
  } catch (e) {
    logger.error(`Error while sending mail: ${inspect(e, { depth: null, maxArrayLength: null, maxStringLength: null })}`)
  }  
}

/*eslint-disable */
require('dotenv').config()
import express from 'express'
import crypto from 'crypto'
import { create }  from 'express-handlebars'
import Router from './router'
import * as docs from './docs/routes'
import multer from 'multer'
import bodyParser from 'body-parser'
import Reaper from 'reap2'
import * as path from 'path'
import * as fs from 'fs'
import * as logger from './utils/logger'
import { MongoClient } from 'mongodb'
import Payments from './payments/payments'
import Posts, { latestDocsDirectory } from './posts'
import rateLimit from 'express-rate-limit'
/* eslint-enable */
const app = express()
logger.init({
  level: process.env.LOGGLY_LEVEL,
  token: process.env.LOGGLY_TOKEN,
  subdomain: process.env.LOGGLY_SUBDOMAIN,
})

logger.info('jsreport website starting')

let connectionString = 'mongodb://'

if (process.env.mongodb_username) {
  connectionString += process.env.mongodb_username + ':' + process.env.mongodb_password + '@'
}
connectionString += process.env.mongodb_address || 'localhost:27017'
if (process.env.mongodb_authdb) {
  connectionString += '/' + process.env.mongodb_authdb
}

console.log('connect to', connectionString)
const client = new MongoClient(connectionString)
let db
client.connect().then(() => {
  logger.info('jsreport website sucessfully connected to the mongo')
  db = client.db('website')

  const payments = new Payments(db)
  const router = Router(payments, db)

  var reaper = new Reaper({ threshold: 300000 })
  reaper.watch(path.join(__dirname, '../../', 'public', 'temp'))
  setInterval(() => {
    reaper.start((err, files) => {
      if (err) {
        console.error('Failed to delete temp file: ' + err)
      }
    })
  }, 10000).unref()

  var hbs = create({
    defaultLayout: 'main',
    extname: '.html',
    helpers: {
      fixCoding: function (content) {
        if (content.charAt(0) === '\uFEFF') {
          content = content.substr(1)
        }
        return content
      },
      toShortDate: function (date) {
        return require('moment')(date).format('MM-DD-YYYY')
      },
      toLongDate: function (date) {
        return require('moment')(date).format('MM-DD-YYYY HH:mm')
      },
      ifEql: function (a, b, o) {
        return a === b ? o.fn(this) : o.inverse(this)
      },
      dump: function (data) {
        return 'dump' + JSON.stringify(data)
      }
    },
  })

  app.use((req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY')
    next()
  })
  app.engine('.html', hbs.engine)
  // app.disable('view cache');
  app.set('view engine', '.html')

  app.use(express.static('public/'))
  app.use(express.static('dist/public'))

  const storage = multer.diskStorage({
    destination: 'public/temp',
    filename: (req, file, cb) => {
      const name = crypto.randomBytes(16).toString('hex')
      cb(null, name + path.extname(file.originalname))
    }
  })

  const upload = multer({ storage })

  app.post('/gumroad', bodyParser.urlencoded({ extended: true, limit: '2mb' }), (req, res) => res.send('Ok'))

  app.post('/temp', upload.any(), function (req: any, res) {
    const files = req.files as any[]

    if (!files || files.length === 0) {
      return res.status(400).send('No file uploaded')
    }

    return res.send(files[0].filename)
  })

  app.get('/', function (req, res) {
    res.render('home', {
      home: true,
      title: 'js' + 'report - javascript based reporting platform',
      description: 'jsreport is an open source reporting platform where reports are designed using popular javascript templating engines.',
    })
  })

  app.get('/learn/dotnet', docs.dotnet)
  app.get('/learn/nodejs', docs.nodejs)
  app.get('/learn/recipes', docs.recipes)
  app.get('/learn/extensions', docs.extensions)
  const blog = Posts(app)
  const refreshContent = () => docs.refresh(blog.prepare)
  app.get('/learn/pull', async (req, res, next) => {
    try {
      await refreshContent()
      res.send('done')
    } catch (e) {
      next(e)
    }
  })
  app.get('/learn/:doc', docs.doc)
  app.get('/learn', docs.learn)
  app.get('/learn/static-resources/:file', docs.staticResources)

  app.get('/online', router.online)
  app.get('/playground', router.playground)
  app.get('/on-prem', router.onprem)
  app.get('/about', router.about)
  app.get('/downloads', router.downloads)
  app.get('/embedding', router.embedding)
  app.get('/buy', router.buyOnPrem)
  app.get('/buy/on-prem', router.buyOnPrem)
  app.get('/buy/support', router.buySupport)
  app.get('/buy/online', router.buyOnline)
  app.get('/buy/thank-you', router.buyThankYou)
  app.get('/showcases', router.showcases)
  app.post('/contact-email', bodyParser.urlencoded({ extended: true, limit: '2mb' }), router.contactEmail)

  payments
    .init()
    .then(async () => {
      if (fs.existsSync(path.join(latestDocsDirectory, 'blog', '_posts'))) {
        const publishBlog = await blog.prepare()
        publishBlog()
        setTimeout(() => {
          refreshContent().catch(e => logger.error('Failed to refresh docs and blog', e))
        }, 30000).unref()
      } else {
        await refreshContent()
      }

      app.get('/sitemap*', function (req, res) {
        const learnDocs = JSON.parse(fs.readFileSync(path.join(latestDocsDirectory, 'docs', 'docs.json'), 'utf8'))
        res.setHeader('Content-Type', 'application/xml')
        res.render('sitemap', {
          posts: blog.getPosts(),
          layout: false,
          docs: Object.keys(learnDocs),
        })
      })

      app.get('*', function (req, res) {
        res.status(404).render('404')
      })

      logger.info('App running on port ' + (process.env.PORT || 3000))
      app.listen(process.env.PORT || 3000)
    })
    .catch((e) => {
      logger.error('Failed to start server', e)
      process.exit()
    })

  const limiter = rateLimit({
    windowMs: 5000,
    max: 20,
  })

  // the admin pages are protected by the secret in the url
  const adminSecret = (req, res, next) => {
    const secret = Buffer.from(process.env.TAXES_SECRET || '')
    const provided = Buffer.from(req.params.secret)

    if (secret.length === 0 || provided.length !== secret.length || !crypto.timingSafeEqual(provided, secret)) {
      return res.status(404).render('404')
    }

    // don't leak the secret to the external scripts on the page through the Referer header
    res.setHeader('Referrer-Policy', 'no-referrer')
    next()
  }

  app.get('/payments/taxes/:secret', [limiter, adminSecret], router.taxes)
  app.post('/api/payments/taxes/:secret', [limiter, adminSecret, bodyParser.json()], router.createTaxes)

  app.get('/payments/pohoda/:secret', [limiter, adminSecret], router.pohoda)
  app.get('/api/payments/pohoda/:secret/status', [limiter, adminSecret], router.pohodaStatus)
  app.post('/api/payments/pohoda/:secret/start', [limiter, adminSecret], router.startPohoda)
  app.get('/api/payments/pohoda/:secret/rdp', [limiter, adminSecret], router.pohodaRdp)
  app.post('/api/payments/pohoda/:secret/stop', [limiter, adminSecret], router.stopPohoda)

  app.get('/payments/checkout/email/:email/:product/:plan?', limiter, router.checkoutWithEmail)

  app.get('/payments/customer/:customerId/invoice/:invoiceId', limiter, router.invoice)
  app.get('/payments/*', limiter, router.payments)
  app.post('/api/payments/checkout', [limiter, bodyParser.json()], router.checkoutSubmit)
  app.post('/api/payments/validate-vat', [limiter, bodyParser.json()], router.validateVat)
  app.post('/api/payments/customer-link', [limiter, bodyParser.json()], router.customerLink)
  app.post('/api/payments/email-verification', [limiter, bodyParser.json()], router.emailVerification)
  app.post('/api/payments/payment-intent', [limiter, bodyParser.json()], router.createPaymentIntent)
  app.post('/api/payments/setup-intent', [limiter, bodyParser.json()], router.createSetupIntent)
  app.get('/api/payments/customer/:id', limiter, router.customerApi)
  app.delete('/api/payments/customer/:customerId/subscription/:productId', limiter, router.cancelSubscription)
  app.put('/api/payments/customer/:customerId/subscription/:productId', [limiter, bodyParser.json()], router.updatePaymentMethod)
  app.post('/api/payments/stripe/hook', [limiter, bodyParser.raw({ type: 'application/json' })], router.stripeHook)
  app.get('/api/payments/stripe/client-secret', limiter, router.stripeClientSecret)
  app.put('/api/payments/customer/:customerId', [limiter, bodyParser.json()], router.updateCustomer)

  app.use((err, req, res, next) => {
    logger.error('Error when processing ' + req.path.replace(/\/(taxes|pohoda)\/[^/]+/, '/$1/***') + '; ' + err.stack)
    res.status(500).send({ error: err.message })
  })

  logger.info('jsreport website initialized')
}, (err) => {
  console.error(err)
  process.exit()
})

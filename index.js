import generator from 'megalodon'
import constructPost from "./bot.js";
import getPostText from './subscribe.js';
import { startMetricsServer, successPosts, failPosts } from './server.js';
import { Bot } from "@skyware/bot";
import "dotenv/config"
import db from "./db.js";
import { convert, ffmscript } from "ffm-script";
import { writeFile, unlink } from "node:fs/promises"
import { tmpdir } from "node:os";
import { join } from "node:path";
import logger from "./logger.js";

const bot = new Bot()

const metricsServer = startMetricsServer(9000)

const getBlobFromURL = async(url) => {
  const resp = await fetch(url)
  const blob = await resp.blob()
  return blob
}

await bot.login({
	identifier: process.env.BSKY_HANDLE, // make sure to update .env with your bot handle!
	password: process.env.BSKY_PW, // make sure to update .env with your bot password (app password is fine)
});

bot.on("error", (err) => {
	logger.error("error!!!", err)
})


// database operations
const insert = db.prepare('INSERT INTO posts (post, status) VALUES (?, ?)')
const deleteStmt = db.prepare(`DELETE FROM posts WHERE id = ?`)
const stmt = db.prepare('SELECT COUNT(*) AS count from posts')
const res = stmt.get()
const tableLength = res.count
failPosts.set(tableLength)

const lastStatus = db.prepare('INSERT INTO lastPost (status) VALUES (?)')
const getLastStatus = db.prepare('SELECT * FROM lastPost WHERE status = ?')

const checkDb = async() => {
    // first check if there are any posts in the database
    if (db.prepare('SELECT EXISTS (SELECT 1 FROM posts LIMIT 1) AS isEmpty').get() != 0) {
        const select = db.prepare('SELECT * from posts')
        const posts = select.all()
        posts.forEach(async post => {
            // attempt to post all posts from the database
        const id = post.id
		let postData = JSON.parse(post.post)
		if ('createdAt' in postData) {
			delete postData.createdAt
		}
        try {

		const postBuffer = await bot.post(postData, { splitLongPost: true}) // convert post data from JSON and send to bot
		logger.info(postBuffer)       
         if (postBuffer.uri !== undefined) { // check if post was successful
                    logger.info("posted from db", postBuffer.uri) // log post uri
		    successPosts.inc()
		    failPosts.dec()
            deleteStmt.run(id) // delete post from database so we don't keep posting it
		lastStatus.run(post.status)
                }
			} catch (err) {
				logger.error(err)
                if (err.cause.description.includes("blob too big")) {
                  let postData = JSON.parse(post.post)
                  if ('createdAt' in postData) {
			                delete postData.createdAt
		            }
                  logger.info("attempting to compress video blob")
                   const inputPath = join(tmpdir(), `input-${Date.now()}.mp4`)
                    const outputPath = join(tmpdir(), `output-${Date.now()}.mp4`)
                   const videoBlob = await getBlobFromURL(postData.video.data)
                   const arrayBuffer = await videoBlob.arrayBuffer()
                    await writeFile(inputPath, Buffer.from(arrayBuffer))
                    try {
                        await convert(inputPath, outputPath, {quality: 'balanced'})
                        const blobResp = await fetch(outputPath)
                        const newBlob = await blobResp.blob()
                        const blobUrl = URL.createObjectURL(newBlob)
                       postData.video.data = blobUrl
                        const posted = await bot.post(postData, {splitLongPost: true})
                        logger.info("posted successfully", posted.uri, postInfo)
                    } catch(err) {
                        logger.error(err)
                    } finally {
                   await unlink(inputPath).catch(() => {})
                   await unlink(outputPath).catch(()=> {})
                   successPosts.inc()
	            failPosts.dec()
                    deleteStmt.run(id)
		lastStatus.run(post.status)
                }
                }
             }
        })
    }
}

const client = generator('mastodon', process.env.INSTANCE_URL, process.env.ACCESS_TOKEN) // instance URL is literally just the URL for the instance you use to log in

const stream = await client.listStreaming(process.env.LIST_ID) // ID of the list where we scrape post data

let lastPostId

const handlePost = async(status) => {
    let newPost = await getPostText(status)
    let postInfo = constructPost(newPost)
    // deal with scenarios where we need to split media attachments (videos/gifs/images) into multiple posts
    let multiPost = false
    let postsArray = []
    // console.log(postInfo)
    if (Array.isArray(postInfo.video)) {
        if (postInfo.video != null && postInfo.images !=null) {
	    multiPost = true
        let { images, ...videoPost } = postInfo
        let { video, ...imagePost } = postInfo
        delete videoPost.images
	    if (postInfo.video.length > 1) {
        multiPost = true
        for (let i=0; i< postInfo.video.length; i++) {
        let {...postData} = postInfo
        postData.video = postInfo.video[i]
        delete postData.images
        postsArray.push(postData)
        }
    } 
	    delete imagePost.video
	    postsArray.push(imagePost)
        } else if (postInfo.video.length > 1) {
        multiPost = true
        for (let i=0; i< postInfo.video.length; i++) {
        let {...postData} = postInfo
        postData.video = postInfo.video[i]
        delete postData.images
        postsArray.push(postData)
        }
    } 
} else {
    postsArray.push(postInfo)
}
 const res = {postsArray: postsArray, status: status.id, multiPost: multiPost}
//  console.log(res)
 return res
}

const postThread = async(postsArray) => {
    const refs = []
    const thread = postsArray.postsArray ?? postsArray
    try {
    let current = await bot.post(thread[0])
    refs.push(current)
    for (const post of thread.slice(1)) {
        current = await current.reply(post)
        refs.push(current)
    }
} catch(err) {
    logger.error(err)
}
    return refs
}

const backFillMissed = async() => {    
	logger.info("checking for missed posts...")
    const res = await client.getListTimeline(process.env.LIST_ID, {limit: 10})
    const chrono = res.data.reverse()
        for (const status of chrono) {
            lastPostId = getLastStatus.get(status.id) ?? undefined
            if (lastPostId) {
                logger.info(`Last post ID ${lastPostId.status} has already been posted.`)
                } else {
                        let newPost = await handlePost(status)
                        if (newPost.multiPost) {
                            const posted = await postThread(newPost)
                            logger.info(`Backfill thread ${newPost.status} successful `, posted)
                            lastStatus.run(newPost.status)
                        } else {
                        newPost.postsArray.forEach(async(post) => {
                            try {
                            const posted = await bot.post(post, {splitLongPost: true})
        			if (posted.uri !== undefined) { 
	                   successPosts.inc()
                            lastStatus.run(newPost.status)
                            logger.info(`Backfill post ${newPost.status} successful `, posted.uri)
				}
                            } catch(err) {
                                logger.error(err)
				failPosts.inc()
                                const jsonData = JSON.stringify(post)
                                insert.run(jsonData, newPost.status)
                            }
                        })
                }
            }
}
}


const startStream = async() => {

    stream.on('connect', () => {
    console.log('connected to Mastodon streaming API')
    console.log('current version 2.1.5')
    backFillMissed().catch(console.error)
    }
    
)

stream.on('update', async (status) => {
    if (status.reblog != null) {
	status = status.reblog       
}
let newPost  = await handlePost(status)
if (newPost.multiPost) {
				try {
                            const posted = await postThread(newPost)
                            logger.info(`Streaming thread ${newPost.status} successful `, posted)
                            lastStatus.run(newPost.status)
				successPosts.inc()
				} catch(err) {
				logger.error(err)
				}
                        } else {
                        newPost.postsArray.forEach(async(post) => {
                            try {
                            const posted = await bot.post(post, {splitLongPost: true})
                           if (posted.uri !== undefined) {
			     successPosts.inc()
                            lastStatus.run(newPost.status)
                            logger.info(`Stream post ${newPost.status} successful `, posted.uri)
}
                            } catch(err) {
                                console.error(err)
				failPosts.inc()
                                const jsonData = JSON.stringify(post)
                                insert.run(jsonData, newPost.status)
                            }
})
                        }
})

stream.on('error', (err) => {
    logger.error(err)
})
    
}

startStream()


checkDb()
setInterval(checkDb, 30*60*1000) // check the db every 30 minutes to see if we missed any posts
// 30 minutes was an arbitrary choice, do whatever you want

process.on("SIGINT", function () {
    try {
        // metricsServer.close()
        // originally I had included bot.shutdown() but it kept mucking things up so I took it out
        stream.stop()
        process.exit(0)
    } catch (err) {
        console.log("Error shutting down gracefully SIGINT: ", err)
        process.exit(1)
    }
})

process.on("SIGTERM", function () {
    try {
        // metricsServer.close()
        stream.stop()
        process.exit(0)
    } catch (err) {
        console.log("Error shutting down gracefully SIGTERM: ", err)
        process.exit(1)
    }
})




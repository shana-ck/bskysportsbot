import generator from 'megalodon'
import constructPost from "./bot.js";
import getPostText from './subscribe.js';
import { startMetricsServer, successPosts, failPosts } from './server.js';
import { Bot } from "@skyware/bot";
import "dotenv/config"
import db from "./db.js";
import { DatabaseSync } from 'node:sqlite'
import { convert, ffmscript } from "ffm-script";
import { writeFile, unlink } from "node:fs/promises"
import { tmpdir } from "node:os";
import { join } from "node:path";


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
	console.log("error!!!", err)
})


// database operations
const insert = db.prepare('INSERT INTO posts (post) VALUES (?)')
const deleteStmt = db.prepare(`DELETE FROM posts WHERE id = ?`)
const stmt = db.prepare('SELECT COUNT(*) AS count from posts')
const res = stmt.get()
const tableLength = res.count
failPosts.set(tableLength)

const lastStatus = db.prepare('INSERT INTO lastPost (status) VALUES (?)')
const getLastStatus = db.prepare('SELECT * FROM lastPost ORDER BY rowid DESC LIMIT 1')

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
                if (postBuffer.uri) { // check if post was successful
                    console.log("posted from db", postBuffer.uri) // log post uri
		    successPosts.inc()
		    failPosts.dec()
            deleteStmt.run(id) // delete post from database so we don't keep posting it
                }
			} catch (err) {
				console.log(err)
                if (err.cause.description.includes("blob too big")) {
                    let postData = JSON.parse(post.post)
                    if ('createdAt' in postData) {
			                delete postData.createdAt
		            }
                    console.log("attempting to compress video blob")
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
                        console.log("posted successfully", posted.uri, postInfo)
                    } catch(err) {
                        console.log(err)
                    } finally {
                    await unlink(inputPath).catch(() => {})
                    await unlink(outputPath).catch(()=> {})
                    successPosts.inc()
		            failPosts.dec()
                    deleteStmt.run(id)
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
	    videoPost.video = videoPost.video[0]
	    delete imagePost.video
	    imagePost.replyRef = {}
	    postsArray.push(videoPost, imagePost)
        } else if (createPost.video.length > 1) {
        multiPost = true
        for (let i=0; i< postInfo.video.length; i++) {
        let {...postData} = postInfo
        postData.video = postInfo.video[i]
        postsArray.push(postData)
        }
    } 
}
    if (!multiPost) {
			try {
				const posted = await bot.post(postInfo, {splitLongPost: true})
				console.log("posted successfully", posted.uri, postInfo)
				successPosts.inc()
                lastStatus.run(status.id)
			} catch (err) {
				console.log(err)
                if (err.cause.description.includes("blob too big")) {
                  console.log("attempting to compress video blob")
                    const inputPath = join(tmpdir(), `input-${Date.now()}.mp4`)
                    const outputPath = join(tmpdir(), `output-${Date.now()}.mp4`)
                    const videoBlob = await getBlobFromURL(postInfo.video.data)
                    const arrayBuffer = await videoBlob.arrayBuffer()
                    await writeFile(inputPath, Buffer.from(arrayBuffer))
                    try {
                        await convert(inputPath, outputPath, {quality: 'balanced'})
                        const blobResp = await fetch(outputPath)
                        const newBlob = await blobResp.blob()
                        const blobUrl = URL.createObjectURL(newBlob)
                        postInfo.video.data = blobUrl
                        const posted = await bot.post(postInfo, {splitLongPost: true})
                        console.log("posted successfully", posted.uri, postInfo)
                        successPosts.inc()
                        lastStatus.run(status.id)
                    } catch(err) {
                        console.log(err)
                    } finally {
                    await unlink(inputPath).catch(() => {})
                    await unlink(outputPath).catch(()=> {})
                }
                }
                console.log(postInfo)
				failPosts.inc()
                const jsonData = JSON.stringify(postInfo) // convert for insertion into db
				insert.run(jsonData) // store post info in the database so we can try to post it again later if the bot failed
			}
        } else if (multiPost) {
		await bot.post(postsArray[0]).then(async(root) => {
        let cid = root.cid
		let uri = root.uri
		successPosts.inc()
		console.log("posted successfully", root.uri)
		 for (let i=0; i< postsArray.length; i++) {
			if (i === 0) {
			continue
			}
                    
            postsArray[i].replyRef["parent"] = {uri: uri, cid: cid}
		    postsArray[i].replyRef["root"] = {uri: uri, cid: cid}
		    try {
			let posted = await bot.post(postsArray[i])
            successPosts.inc()
            lastStatus.run(status.id)
			console.log("reply successful", posted.uri)
                } catch(err) {
                    console.log(err)
                    console.log(postsArray[i])
                    failPosts.inc()
                    const jsonData = JSON.stringify(postsArray[i]) // convert for insertion into db
                    insert.run(jsonData)
            }
        }
    })
}
}


const backFillMissed = async() => {
    lastPostId = getLastStatus.get() || undefined
	console.log("checking for missed posts...")
	console.log(lastPostId)
    if (lastPostId) {
        let minId = lastPostId.status
        while (true) {
            const res = await client.getListTimeline(process.env.LIST_ID, {limit: 20})
            if (res.data.length === 0) break
            const chrono = res.data.reverse()
            for (const status of chrono) {
                await handlePost(status)
                minId = status.id
            }
        }
    }
}

const startStream = async() => {

    stream.on('connect', () => {
    console.log('connected to Mastodon streaming API')
    console.log('current version 2.0.5')
    backFillMissed().catch(console.error)
    }
    
)

stream.on('update', async (status) => {
    if (status.reblog != null) {
	status = status.reblog
    }
    await handlePost(status)
})
stream.on('error', (err) => {
    console.error(err)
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




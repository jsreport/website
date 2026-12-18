import * as Prism from 'prismjs'
import * as languages from 'prism-languages'
import Poet from 'poet'
import marked from 'marked'
import express from 'express'
import path from 'path'

export const latestDocsDirectory = path.resolve('views/learn/docs/latest')

export default function (app) {
    var poet = Poet(app, {
        postsPerPage: 300
    });

    const markdownOptions = {
        highlight: function (code, lang, callback) {
            try {
                return callback(null, Prism.highlight(code, languages[lang]));
            } catch (err) {
                callback(err)
            }
        }
    };

    poet.addTemplate({
        ext: 'md',
        fn: function (s, cb) {           
            marked(s.source, markdownOptions, function (err, content) {
                if (err) return cb(err);
                cb(null, content);
            });
        }
    });

    const resources = path.join(latestDocsDirectory, 'blog', 'static-resources')
    app.use('/blog', express.static(path.join(resources, 'blog')))
    app.use('/img/blog', express.static(path.join(resources, 'img', 'blog')))

    poet.addRoute('/blog/:post', function (req, res, next) {
        var post = poet.helpers.getPost(req.params.post);

        if (post) {
            res.render('post', {
                post: post,
                linkDocCss: true,
                url: "https://jsreport.net" + post.url,
                id: req.params.slug,
                blog: true,
                lastPosts: poet.helpers.getPosts(0, 3),
                title: post.title
            });
        } else {
            res.sendStatus(404);
        }
    });

    poet.addRoute('/blog', function (req, res) {
        res.render('page', {
            posts: poet.helpers.getPosts(0, 300),
            blog: true,
            title: "Blog about jsreport"
        });
    });


    return {
        getPosts: () => poet.helpers.getPosts(0, poet.helpers.getPostCount()),
        async prepare(latestDirectory = latestDocsDirectory) {
            const next = Poet({ locals: {} }, {
                ...poet.options,
                posts: path.join(latestDirectory, 'blog', '_posts'),
                routes: {}
            })
            next.options.routes = poet.options.routes
            try {
                await next.init()
            } finally {
                next.unwatch()
            }
            return () => {
                poet.posts = next.posts
                poet.clearCache()
            }
        }
    };
}

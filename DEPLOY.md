# Putting Thermal Ground online (free, about 15 minutes)

You need two free accounts: GitHub (stores the code) and Render (runs it).

## 1. Put the code on GitHub

1. Unzip `thermal-ground-v6.zip`. Open the `uhi-fullstack` folder.
2. Go to github.com and sign up or log in.
3. Click the **+** at the top right, then **New repository**.
4. Name it `thermal-ground`, leave it **Public**, and click **Create repository**.
5. On the next page, click the link **uploading an existing file**.
6. Drag in everything inside `uhi-fullstack`: the `server` folder, the `public` folder, `README.md` and `DEPLOY.md`. Drag the folders themselves so the structure stays the same.
7. Click **Commit changes** and wait for the upload to finish.

## 2. Run it on Render

1. Go to render.com and click **Get Started**. Sign up with your GitHub account.
2. Click **New +**, then **Web Service**.
3. Pick your `thermal-ground` repository (click **Configure GitHub** if it isn't listed and allow access to it).
4. Fill in the settings:
   - **Name:** thermal-ground
   - **Root Directory:** `server`
   - **Runtime:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
5. Click **Create Web Service**. The log runs for 2 to 3 minutes. When it says **Live**, it's running.
6. Open the link at the top (it ends in `.onrender.com`). The top right of the site should say **Live data**. Search `Rutherford NJ` to test.

## 3. Optional: use thermoground.com

In Render, open the service, go to **Settings**, then **Custom Domains**, and add `thermoground.com`. Render shows DNS records. Copy them into the DNS settings wherever you bought the domain. It can take up to a few hours to work.

## Good to know

- A free Render service goes to sleep after 15 minutes with no visitors. The next visit takes about a minute to wake it up. Before a demo or judging, open the site a minute early.
- To update the site later, upload the changed files to the same GitHub repository. Render redeploys automatically.

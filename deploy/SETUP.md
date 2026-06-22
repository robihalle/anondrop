# anondrop - Deployment Guide

## Requirements
- Ubuntu 22.04 / 24.04
- Node.js 18+
- nginx
- certbot (for HTTPS)
- Anyone Protocol client (for hidden service access)

## 1. Clone the repo

    git clone https://github.com/robihalle/anondrop.git
    cd anondrop

## 2. Install backend dependencies

    cd backend
    npm install

## 3. Create directories

    sudo mkdir -p /opt/anondrop/storage
    sudo cp -r frontend /opt/anondrop/
    sudo chown -R $USER:$USER /opt/anondrop

## 4. Set up the systemd service

    sudo cp deploy/anondrop.service /etc/systemd/system/anondrop.service
    sudo systemctl edit anondrop.service

Add into the editor:

    [Service]
    Environment=ANONDROP_ADMIN_USER=admin
    Environment=ANONDROP_ADMIN_PASS=your-strong-password

Then:

    sudo systemctl daemon-reload
    sudo systemctl enable --now anondrop.service

## 5. Set up nginx

    sudo cp deploy/nginx-anondrop.conf /etc/nginx/sites-available/anondrop
    sudo nano /etc/nginx/sites-available/anondrop
    sudo ln -s /etc/nginx/sites-available/anondrop /etc/nginx/sites-enabled/anondrop
    sudo nginx -t && sudo systemctl reload nginx

## 6. HTTPS with Let's Encrypt

    sudo apt install -y certbot python3-certbot-nginx
    sudo certbot --nginx -d YOUR_DOMAIN -d www.YOUR_DOMAIN --redirect
    sudo certbot renew --dry-run

## 7. Anyone hidden service

Add to your anonrc:

    HiddenServiceDir /var/lib/anon/hidden_service/
    HiddenServicePort 80 127.0.0.1:1080

Restart the Anyone client. Your .anyone address appears in:

    cat /var/lib/anon/hidden_service/hostname

## 8. Firewall

    sudo ufw allow 22/tcp
    sudo ufw allow 80/tcp
    sudo ufw allow 443/tcp
    sudo ufw enable

## Admin dashboard

- URL: https://YOUR_DOMAIN/admin
- Credentials: set via systemd environment (step 4)
- /admin is blocked on the hidden-service vhost by design

## Storage quota

Default: 50 GB. To change, edit server.js:

    const QUOTA_BYTES = 50 * 1024 * 1024 * 1024;

## Security notes

- Files are encrypted client-side with AES-256-GCM before upload
- The decryption key lives only in the URL fragment and never reaches the server
- The server stores only authenticated ciphertext
- Losing the share link (and password, if set) makes recovery impossible by design

# Builds the DigitalOcean Marketplace 1-Click image: Ubuntu 24.04 with Docker, and bin/install.sh on a Droplet's first boot,
# so every Droplet generates its own PocketBase password. Creates a billed build Droplet and leaves a snapshot.
#
#   export DIGITALOCEAN_TOKEN=...
#   packer init bin/deploy/digitalocean.pkr.hcl
#   packer build bin/deploy/digitalocean.pkr.hcl
#
# The cleanup and image check are DigitalOcean's own: https://github.com/digitalocean/marketplace-partners
packer {
  required_plugins {
    digitalocean = {
      version = ">= 1.0.4"
      source  = "github.com/digitalocean/digitalocean"
    }
  }
}

variable "do_token" {
  type      = string
  default   = env("DIGITALOCEAN_TOKEN")
  sensitive = true
}

# The smallest disk, so that every Droplet size can use the image.
source "digitalocean" "codeotter" {
  api_token     = var.do_token
  image         = "ubuntu-24-04-x64"
  region        = "nyc3"
  size          = "s-1vcpu-1gb"
  ssh_username  = "root"
  snapshot_name = "codeotter-24-04-${formatdate("YYYYMMDDhhmm", timestamp())}"
}

build {
  sources = ["source.digitalocean.codeotter"]

  provisioner "shell" {
    inline = ["cloud-init status --wait"]
  }

  provisioner "file" {
    destination = "/var/lib/cloud/scripts/per-instance/001_onboot"
    content     = <<-EOF
      #!/bin/bash
      set -euo pipefail
      curl -fsSL https://raw.githubusercontent.com/dharmeshgurnani/CodeOtter/main/bin/install.sh | bash
    EOF
  }

  provisioner "file" {
    destination = "/etc/update-motd.d/99-one-click"
    content     = <<-EOF
      #!/bin/sh
      cat <<MOTD
      CodeOtter: $(grep '^APP_URL=' /opt/codeotter/.env 2>/dev/null | cut -d= -f2- || true)
      The first account to sign in becomes the owner.
      First boot log: /var/log/cloud-init-output.log

      HTTPS: point a DNS A record at this Droplet, set these in /opt/codeotter/.env,
      then run: cd /opt/codeotter && docker compose up -d
        APP_URL=https://review.example.com
        CODEOTTER_DOMAIN=review.example.com
        COMPOSE_FILE=docker-compose.yml:caddy.yml

      Docs: https://docs.codeotter.io/docs/docker-quickstart
      MOTD
    EOF
  }

  provisioner "shell" {
    environment_vars = ["DEBIAN_FRONTEND=noninteractive", "LC_ALL=C"]
    inline = [
      "set -e",
      "chmod +x /var/lib/cloud/scripts/per-instance/001_onboot /etc/update-motd.d/99-one-click",
      "apt-get -qqy update",
      "apt-get -qqy -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade",
      "curl -fsSL https://get.docker.com | sh",
      "ufw limit ssh && ufw allow http && ufw allow https && ufw allow 4747/tcp && ufw --force enable",
      "mkdir -p /root/do && cd /root/do",
      "curl -fsSL --remote-name-all https://raw.githubusercontent.com/digitalocean/marketplace-partners/master/scripts/{90-cleanup,99-img-check}.sh",
      "bash 90-cleanup.sh",
      "bash 99-img-check.sh",
      "rm -r /root/do",
    ]
  }
}

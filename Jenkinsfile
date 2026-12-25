// Pipeline job on main: build the image on the Mac agent, push it to GHCR, then point the GitOps repo at the new tag.
// Argo CD on the Mac mini k3s cluster picks the change up and deploys it.
//
// Jenkins setup (shared with the other projects):
//   - Agent labelled 'macbook' runs Docker.
//   - Credentials:
//       ghcr-credentials : Username/Password = GitHub user + classic PAT with write:packages
//       gitops-token     : Username/Password = GitHub user + fine-grained PAT, homelab-gitops only, Contents read/write
pipeline {
    agent { label 'macbook' }

    options {
        disableConcurrentBuilds()
        timeout(time: 15, unit: 'MINUTES')
        buildDiscarder(logRotator(numToKeepStr: '20'))
    }

    // GitHub calls the Jenkins webhook on every push.
    triggers {
        githubPush()
    }

    environment {
        IMAGE = 'ghcr.io/mike-urssu/ming-mang-mong'
        GITOPS_REPO = 'https://github.com/mike-urssu/homelab-gitops.git'
        GITOPS_FILE = 'projects/ming-mang-mong/kustomization.yaml'
    }

    stages {
        stage('Publish image') {
            steps {
                withCredentials([usernamePassword(credentialsId: 'ghcr-credentials',
                        usernameVariable: 'GHCR_USER', passwordVariable: 'GHCR_TOKEN')]) {
                    sh '''
                        # The agent runs as a system daemon without the user's keychain, so Docker's keychain credential
                        # helpers fail (Keychain Error -61). The macOS CLI picks such a helper whenever one is on the PATH,
                        # so run docker with the helpers hidden and a throwaway config; it is removed when the step ends.
                        DOCKER_BIN="$(command -v docker)"
                        docker() { PATH=/usr/bin:/bin:/usr/sbin:/sbin "$DOCKER_BIN" "$@"; }
                        export DOCKER_HOST="$(docker context inspect --format '{{.Endpoints.docker.Host}}')"
                        export DOCKER_CONFIG="$(mktemp -d)"
                        trap 'rm -rf "$DOCKER_CONFIG"' EXIT
                        ln -s "$HOME/.docker/cli-plugins" "$DOCKER_CONFIG/cli-plugins" # buildx
                        echo "$GHCR_TOKEN" | docker login ghcr.io -u "$GHCR_USER" --password-stdin
                        docker build --pull --platform linux/arm64 -t "$IMAGE:$GIT_COMMIT" -t "$IMAGE:latest" .
                        # Test the exact image before pushing it. The test file is not in the image, so pass it on stdin.
                        docker run --rm -i --user root "$IMAGE:$GIT_COMMIT" \\
                            sh -c 'cat > server.test.js && node --test' < server.test.js
                        docker push "$IMAGE:$GIT_COMMIT"
                        docker push "$IMAGE:latest"
                    '''
                }
            }
        }

        // Points the GitOps repo at this build's image; Argo CD rolls it out. Reverting that commit is a rollback.
        stage('Deploy') {
            steps {
                withCredentials([gitUsernamePassword(credentialsId: 'gitops-token')]) {
                    sh '''
                        set -eu
                        WORK="$(mktemp -d)"
                        trap 'rm -rf "$WORK"' EXIT
                        # The daemon agent cannot open the login keychain, so skip the macOS credential helper.
                        git -c credential.helper= clone -q --depth 1 --branch main "$GITOPS_REPO" "$WORK"
                        cd "$WORK"
                        sed "s/^\\( *newTag:\\).*/\\1 $GIT_COMMIT/" "$GITOPS_FILE" > "$GITOPS_FILE.new"
                        mv "$GITOPS_FILE.new" "$GITOPS_FILE"
                        grep -q "newTag: $GIT_COMMIT" "$GITOPS_FILE"
                        if git diff --quiet; then
                            echo "already on $GIT_COMMIT"
                            exit 0
                        fi
                        git -c user.name=jenkins -c user.email=jenkins@localhost \\
                            commit -qam "ming-mang-mong: $GIT_COMMIT"
                        for i in 1 2 3; do
                            git -c credential.helper= push -q origin HEAD:main && exit 0
                            git -c credential.helper= -c user.name=jenkins -c user.email=jenkins@localhost \\
                                pull -q --rebase origin main
                        done
                        echo "could not push to the GitOps repo"
                        exit 1
                    '''
                }
            }
        }
    }

    post {
        always {
            cleanWs()
        }
    }
}

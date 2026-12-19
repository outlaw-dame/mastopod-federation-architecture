<?php

declare(strict_types=1);

namespace App\Commands;

use App\Entities\Podcast;
use App\Entities\Post as CastopodPost;
use App\Models\PodcastModel;
use App\Models\PostModel;
use CodeIgniter\CLI\BaseCommand;
use CodeIgniter\CLI\CLI;
use CodeIgniter\Files\File;
use CodeIgniter\I18n\Time;
use RuntimeException;

final class InteropCreatePodcast extends BaseCommand
{
    protected $group = 'Interop';
    protected $name = 'interop:create-podcast';
    protected $description = 'Creates the real podcast actor used by the local federation proof.';

    public function run(array $params): void
    {
        if (getenv('AP_INTEROP_CASTOPOD_BOOTSTRAP') !== '1') {
            throw new RuntimeException('Interop bootstrap authority is disabled.');
        }

        $handle = getenv('AP_INTEROP_CASTOPOD_HANDLE') ?: 'interop';
        if (preg_match('/^[a-z0-9_]{1,32}$/D', $handle) !== 1) {
            throw new RuntimeException('Invalid interop podcast handle.');
        }

        $podcastModel = new PodcastModel();

        // With AP_INTEROP_CASTOPOD_POST set, publish that text as a new post of
        // the existing podcast (as the admin's post form does) and print its URI.
        $message = getenv('AP_INTEROP_CASTOPOD_POST');
        if (is_string($message) && $message !== '') {
            $this->publishPost($podcastModel, $handle, $message);
            return;
        }

        if ($podcastModel->where('handle', $handle)->countAllResults() > 0) {
            CLI::write('Castopod federation target already exists.');
            return;
        }

        $user = model('UserModel')->where('username', 'interopadmin')->first();
        if ($user === null || ! is_numeric($user->id)) {
            throw new RuntimeException('Interop superadmin is missing.');
        }

        $coverPath = WRITEPATH . 'temp/interop-cover.png';
        $image = imagecreatetruecolor(1400, 1400);
        if ($image === false) {
            throw new RuntimeException('Unable to allocate the interop cover image.');
        }
        $background = imagecolorallocate($image, 25, 52, 79);
        imagefill($image, 0, 0, $background);
        if (! imagepng($image, $coverPath, 9)) {
            imagedestroy($image);
            throw new RuntimeException('Unable to write the interop cover image.');
        }
        imagedestroy($image);

        try {
            $podcast = new Podcast([
                'created_by' => (int) $user->id,
                'updated_by' => (int) $user->id,
                'title' => 'Interop Federation Podcast',
                'handle' => $handle,
                'cover' => new File($coverPath, true),
                'description_markdown' => 'Real Castopod federation target.',
                'language_code' => 'en',
                'category_id' => 1,
                'owner_name' => 'Interop',
                'owner_email' => 'interop@castopod.org',
                'is_owner_email_removed_from_feed' => true,
                'type' => 'episodic',
                'is_locked' => false,
                'published_at' => gmdate('Y-m-d H:i:s'),
            ]);
            $id = $podcastModel->insert($podcast, true);
            if (! is_numeric($id) || (int) $id < 1) {
                throw new RuntimeException('Castopod podcast creation failed: ' . json_encode($podcastModel->errors()));
            }
        } finally {
            @unlink($coverPath);
        }

        CLI::write('Created real Castopod podcast actor.');
    }

    private function publishPost(PodcastModel $podcastModel, string $handle, string $message): void
    {
        if (preg_match('/^[A-Za-z0-9 _.,!?-]{1,400}$/D', $message) !== 1) {
            throw new RuntimeException('Invalid interop post text.');
        }
        $podcast = $podcastModel->where('handle', $handle)->first();
        $user = model('UserModel')->where('username', 'interopadmin')->first();
        if ($podcast === null || $user === null) {
            throw new RuntimeException('Interop podcast or superadmin is missing.');
        }

        $post = new CastopodPost([
            'actor_id'     => $podcast->actor_id,
            'published_at' => Time::now(),
            'created_by'   => (int) $user->id,
        ]);
        $post->message = $message;

        $postModel = new PostModel();
        if (! $postModel->addPost($post, false, true)) {
            throw new RuntimeException('Castopod post creation failed: ' . json_encode($postModel->errors()));
        }

        CLI::write('AP_POST_URI=' . $post->uri);
    }
}
